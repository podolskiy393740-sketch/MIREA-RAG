from __future__ import annotations

import asyncio
import time
from dataclasses import replace
from typing import Literal

from src.domain.entities import Answer, Chunk, Document, Query
from src.domain.ports import (
    ChunkerPort,
    DocumentStorePort,
    EmbedderPort,
    FullTextStorePort,
    LLMPort,
    VectorStorePort,
)
from src.infrastructure.llm.prompt_templates import (
    INSUFFICIENT_DATA_MARKER,
    build_expansion_prompt,
    build_prompt,
    parse_expanded_queries,
)
from src.infrastructure.retrieval.rrf import rrf_fuse_multi

_SEARCH_TOP_K = 10
# Грубый предфильтр числом чанков после RRF (до тонкой обрезки по
# токен-бюджету в build_prompt — см. prompt_templates.py).
_MAX_CONTEXT_CHUNKS = 5

# Кэш результатов Query Expansion: один и тот же вопрос студента не должен
# дважды гонять LLM для генерации синонимов. TTL 1 час, лимит 512 записей.
_EXPAND_CACHE: dict[str, tuple[list[str], float]] = {}
_EXPAND_CACHE_TTL = 3600
_EXPAND_CACHE_MAX = 512

NO_ANSWER_FOUND_TEXT = (
    "Не удалось подтвердить ответ по документам. Уточните вопрос или создайте обращение сотруднику."
)


class AnswerQuestionUseCase:
    """Основной сценарий Q&A (см. ARCHITECTURE.md).

    Порты опциональны и деградируют по отдельности:
    - без fulltext_store вообще нет поиска -> человеческий фолбек;
    - без vector_store/embedder работает только FTS-ветка гибридного
      поиска (модель эмбеддингов уже выбрана — Qwen3-Embedding, но это
      не значит, что векторное хранилище обязано быть поднято везде);
    - без llm поиск отрабатывает полностью (можно увидеть, что нашёл
      RRF), но финальный ответ не генерируется — LLM ещё не выбрана
      (открытый вопрос, см. CLAUDE.md), нельзя реализовывать как решение
      по умолчанию.

    Снижение галлюцинаций (требование куратора, см. CLAUDE.md) сделано
    механически, а не только в тексте промпта: если retrieval не нашёл
    ни одного чанка, LLM вообще не вызывается — ей физически не на чём
    галлюцинировать. Если LLM всё равно возвращает маркер "источники не
    содержат ответа" (см. prompt_templates.py), это тоже уходит в
    человеческий фолбек, а не показывается студенту как уверенный ответ.
    """

    def __init__(
        self,
        vector_store: VectorStorePort | None = None,
        fulltext_store: FullTextStorePort | None = None,
        embedder: EmbedderPort | None = None,
        llm: LLMPort | None = None,
    ) -> None:
        self._vector_store = vector_store
        self._fulltext_store = fulltext_store
        self._embedder = embedder
        self._llm = llm

    async def execute(self, query: Query) -> Answer:
        if self._fulltext_store is None:
            return Answer(
                text="База знаний временно недоступна. Попробуйте позже или создайте обращение сотруднику.",
                needs_human_fallback=True,
            )

        context_chunks = await self._retrieve(query)

        if self._llm is None:
            return Answer(
                text="Генерация ответа временно недоступна. Можно создать обращение сотруднику.",
                sources=context_chunks,
                needs_human_fallback=True,
            )

        if not context_chunks:
            return Answer(text=NO_ANSWER_FOUND_TEXT, needs_human_fallback=True)

        prompt = build_prompt(query.text, context_chunks, query.user_context)
        try:
            answer_text = await self._llm.generate(prompt)
        except Exception:
            # Осознанно широкий except: сеть/лимиты/невалидный ответ
            # внешнего API — любой сбой LLM должен уйти в человеческий
            # фолбек, а не уронить ответ бота студенту.
            return Answer(text=NO_ANSWER_FOUND_TEXT, sources=context_chunks, needs_human_fallback=True)

        if INSUFFICIENT_DATA_MARKER in answer_text:
            return Answer(text=NO_ANSWER_FOUND_TEXT, sources=context_chunks, needs_human_fallback=True)

        return Answer(text=answer_text, sources=context_chunks)

    async def _expand_queries(self, text: str) -> list[str]:
        """Генерирует 2 синонимичных варианта запроса через LLM для Query Expansion.
        Результат кэшируется на 1 час — повторные одинаковые вопросы не гоняют LLM.
        При любой ошибке возвращает [text] — retrieval деградирует до одного запроса."""
        if self._llm is None:
            return [text]

        now = time.monotonic()
        cached = _EXPAND_CACHE.get(text)
        if cached and now - cached[1] < _EXPAND_CACHE_TTL:
            return cached[0]

        try:
            raw = await self._llm.generate(build_expansion_prompt(text))
            result = parse_expanded_queries(raw, original=text)
        except Exception:
            return [text]

        # Ограничиваем размер кэша: при превышении удаляем самые старые записи.
        if len(_EXPAND_CACHE) >= _EXPAND_CACHE_MAX:
            oldest = sorted(_EXPAND_CACHE.items(), key=lambda kv: kv[1][1])[:64]
            for k, _ in oldest:
                _EXPAND_CACHE.pop(k, None)
        _EXPAND_CACHE[text] = (result, now)
        return result

    async def _retrieve(self, query: Query) -> list[Chunk]:
        # Embed и expand запускаются одновременно: embed работает на оригинальном
        # тексте запроса, который известен заранее — не нужно ждать expansion.
        # Это убирает Qwen-инференс (~0.5-2с) с критического пути.
        embed_future = None
        if self._vector_store is not None and self._embedder is not None:
            embed_future = asyncio.ensure_future(self._embedder.embed([query.text]))

        try:
            query_variants = await self._expand_queries(query.text)
            # Same session => sequential FTS. Ranking and FTS×3/vector×1 unchanged.
            fts_lists = []
            for q_text in query_variants:
                fts_lists.append(await self._fulltext_store.search(q_text, top_k=_SEARCH_TOP_K))
            vector_list = []
            if embed_future is not None:
                query_embedding = (await embed_future)[0]
                vector_list = await self._vector_store.search(query_embedding, top_k=_SEARCH_TOP_K)
            fused = rrf_fuse_multi(fts_lists + ([vector_list] if vector_list else []))
            return [r.chunk for r in fused[:_MAX_CONTEXT_CHUNKS]]
        finally:
            if embed_future is not None:
                if not embed_future.done():
                    embed_future.cancel()
                await asyncio.gather(embed_future, return_exceptions=True)


class IngestDocumentUseCase:
    """Индексация документа: документ -> чанкинг -> FTS (всегда) ->
    векторное хранилище (только если подключены embedder и vector_store).

    document_store обязателен: chunks.document_id — внешний ключ на
    documents.id в Postgres, документ должен быть сохранён до его чанков.

    Модель эмбеддингов — открытый вопрос (см. CLAUDE.md), поэтому векторная
    ветка опциональна: без неё документ всё равно проиндексируется в FTS и
    станет доступен гибридному поиску (RRF) частично уже сейчас, а
    векторная ветка подключается позже без изменений в этом use case.
    """

    def __init__(
        self,
        chunker: ChunkerPort,
        document_store: DocumentStorePort,
        fulltext_store: FullTextStorePort,
        vector_store: VectorStorePort | None = None,
        embedder: EmbedderPort | None = None,
    ) -> None:
        self._chunker = chunker
        self._document_store = document_store
        self._fulltext_store = fulltext_store
        self._vector_store = vector_store
        self._embedder = embedder

    async def execute(self, document: Document, mode: Literal["replace", "merge"] = "replace") -> list[Chunk]:
        if mode not in {"replace", "merge"}:
            raise ValueError("Unknown ingestion mode")
        if mode == "merge":
            if not hasattr(self._document_store, "get"):
                raise ValueError("Merge requires a readable document store")
            existing = await self._document_store.get(document.id)
            if existing:
                paragraphs = list(dict.fromkeys(existing.raw_text.split("\n\n") + document.raw_text.split("\n\n")))
                document = replace(document, raw_text="\n\n".join(p for p in paragraphs if p.strip()))
        chunks = self._chunker.chunk(document)
        # Compute before writing; storage repositories share one transaction.
        embeddings = None
        if self._vector_store is not None and self._embedder is not None and chunks:
            embeddings = await self._embedder.embed([chunk.text for chunk in chunks])
            if len(embeddings) != len(chunks):
                raise ValueError("Embedding count does not match chunks")
        await self._document_store.upsert(document)
        for chunk in chunks:
            await self._fulltext_store.upsert(chunk)

        if embeddings is not None:
            for chunk, embedding in zip(chunks, embeddings, strict=True):
                await self._vector_store.upsert(chunk, embedding)

        return chunks
