'use strict';

// Safe Markdown subset built exclusively with DOM APIs. Model output is never HTML.
function safeLink(value) {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null; }
  catch { return null; }
}

function renderAnswer(element, text) {
  element.replaceChildren();
  for (const line of text.split('\n')) {
    const p = document.createElement(/^#{1,3}\s/.test(line) ? 'h4' : 'p');
    const value = line.replace(/^#{1,3}\s/, '');
    const pattern = /(\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^\s)]+)\))/g;
    let end = 0;
    for (const match of value.matchAll(pattern)) {
      p.append(document.createTextNode(value.slice(end, match.index)));
      if (match[2]) { const b = document.createElement('strong'); b.textContent = match[2]; p.append(b); }
      else {
        const url = safeLink(match[4]);
        if (url) { const a = document.createElement('a'); a.textContent = match[3]; a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; p.append(a); }
        else p.append(document.createTextNode(match[3]));
      }
      end = match.index + match[0].length;
    }
    p.append(document.createTextNode(value.slice(end)));
    element.append(p);
  }
}

async function api(path, options = {}) {
  const response = await fetch('/api' + path, { credentials: 'same-origin', ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(typeof data.detail === 'string' ? data.detail : `Не удалось выполнить запрос (${response.status})`);
  }
  return response.json();
}

class MireaChat {
  constructor({ userContext = null, showPrivacyBanner = false, target = null } = {}) {
    this.userContext = userContext; this.showPrivacyBanner = showPrivacyBanner;
    this.target = target; this.isLoading = false; this.consent = false;
    this.controller = null; this.mode = 'local';
  }

  mount() {
    this.panel = document.createElement('section');
    this.panel.className = 'chat-panel' + (this.target ? ' embedded' : ' floating hidden');
    this.panel.setAttribute('aria-label', 'Диалог с НейроГидом');
    this.panel.innerHTML = `<header class="chat-header"><div><span class="eyebrow">ПОМОЩНИК СТУДЕНТА</span><h2>Давайте разберёмся</h2><p class="chat-subtitle">Ответы по документам · без доступа к реальному ЛКС</p></div><div class="chat-controls"><button class="icon-btn privacy-settings" aria-label="Настройки приватности">⚙</button><button class="icon-btn chat-close" aria-label="Закрыть чат">×</button></div></header><div class="chat-messages" role="log" aria-live="polite" aria-label="Сообщения"></div><div class="quick-questions"></div><form class="chat-input-area"><label class="sr-only" for="question">Ваш вопрос</label><textarea id="question" class="chat-input" maxlength="4000" placeholder="Например, как получить место в общежитии?" rows="2" required></textarea><div class="input-footer"><span>Не указывайте паспорт, СНИЛС и другие личные данные</span><button class="chat-send" type="submit">Спросить ↗</button></div></form>`;
    (this.target || document.body).append(this.panel);
    this.messagesEl = this.panel.querySelector('.chat-messages');
    this.inputEl = this.panel.querySelector('.chat-input'); this.sendBtn = this.panel.querySelector('.chat-send');
    this.quickEl = this.panel.querySelector('.quick-questions');
    this.panel.querySelector('.privacy-settings').onclick = () => this._showPrivacySettings();
    this.panel.querySelector('.chat-close').onclick = () => this.close();
    this.panel.querySelector('form').onsubmit = e => { e.preventDefault(); const q = this.inputEl.value.trim(); if (q.length >= 2 && !this.isLoading) { this.inputEl.value = ''; this._sendMessage(q); } };
    this.inputEl.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.panel.querySelector('form').requestSubmit(); } };
    if (!this.target) {
      this.fab = document.createElement('button'); this.fab.className = 'chat-fab'; this.fab.textContent = 'Спросить НейроГид';
      this.fab.onclick = () => this.open(); document.body.append(this.fab);
    }
    this._appendMessage('bot', 'Помогу найти правило, условия и следующий шаг. Начните с вопроса об общежитии, стипендии, оплате или документах.');
    for (const q of ['Как получить место в общежитии?', 'Какие бывают стипендии?', 'Как оплатить обучение?']) {
      const b = document.createElement('button'); b.className = 'quick-btn'; b.textContent = q;
      b.onclick = () => { if (!this.isLoading) this._sendMessage(q); }; this.quickEl.append(b);
    }
    this.ready = this._init();
  }

  async _init() {
    try {
      const state = await api('/session', { method: 'POST' });
      this.consent = state.academic; this.mode = state.mode;
      this.panel.querySelector('.chat-subtitle').textContent = state.mode === 'prototype'
        ? 'Прототип · запросы обрабатывает внешний LLM API. Только публичные и вымышленные данные.'
        : state.mode === 'offline' ? 'Тестовый режим · генерация отключена' : 'Локальный режим генерации';
      if (this.showPrivacyBanner && !sessionStorage.getItem('neuroguide_privacy_seen')) {
        const banner = document.createElement('div'); banner.className = 'privacy-banner';
        const note = document.createElement('span'); note.textContent = 'Профиль передаётся помощнику только после включения в настройках. Можно пользоваться без него. ';
        const button = document.createElement('button'); button.textContent = 'Настроить приватность'; button.onclick = () => this._showPrivacySettings();
        const close = document.createElement('button'); close.textContent = 'Понятно'; close.onclick = () => { sessionStorage.setItem('neuroguide_privacy_seen', '1'); banner.remove(); };
        banner.append(note, button, close); this.messagesEl.before(banner);
      }
      return true;
    } catch { this._appendMessage('bot', 'Не удалось подключиться к хранилищу. Попробуйте отправить вопрос ещё раз позже.', true); return false; }
  }

  open() { this.panel.classList.remove('hidden'); this.inputEl.focus(); }
  close() { if (!this.target) this.panel.classList.add('hidden'); }
  destroy() { this.controller?.abort(); this.panel.remove(); this.fab?.remove(); }

  _appendMessage(role, text, fallback = false) {
    const msg = document.createElement('article'); msg.className = `msg ${role}${fallback ? ' fallback' : ''}`;
    const label = document.createElement('span'); label.className = 'msg-label'; label.textContent = role === 'bot' ? 'НейроГид' : 'Вы';
    const bubble = document.createElement('div'); bubble.className = 'msg-bubble';
    if (role === 'bot') renderAnswer(bubble, text); else bubble.textContent = text;
    msg.append(label, bubble); this.messagesEl.append(msg); this._scroll(); return msg;
  }
  _scroll() { this.messagesEl.scrollTop = this.messagesEl.scrollHeight; }
  _loading(value) { this.isLoading = value; this.sendBtn.disabled = value; this.inputEl.disabled = value; this.sendBtn.textContent = value ? 'Ищу ответ…' : 'Спросить ↗'; }

  async _sendMessage(question) {
    if (this.isLoading) return;
    this._loading(true); this.quickEl.replaceChildren();
    this._appendMessage('user', question);
    const msg = this._appendMessage('bot', 'Проверяю документы…'); const bubble = msg.querySelector('.msg-bubble');
    let reader, timer, completed = false;
    try {
      if (!await this.ready) { this.ready = this._init(); if (!await this.ready) throw new Error('Хранилище временно недоступно'); }
      // Recheck authoritative consent before every request, including revocation in another tab.
      const state = await api('/session', { method: 'POST' }); this.consent = state.academic;
      this.controller = new AbortController(); timer = setTimeout(() => this.controller.abort(), 55000);
      const body = { question };
      if (this.consent && this.userContext) body.user_context = this.userContext;
      const response = await fetch('/api/ask/stream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: this.controller.signal });
      if (!response.ok) { const error = await response.json().catch(() => ({})); throw new Error(error.detail || 'Сервис временно недоступен'); }
      reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '', text = '';
      const event = data => {
        if (data.token !== undefined) text += data.token;
        if (data.replace !== undefined) text = data.replace;
        renderAnswer(bubble, text); this._scroll();
        if (data.done) {
          completed = true; this._sources(msg, data.sources || []); this._feedback(msg, data.request_id);
          if (data.needs_human_fallback) { msg.classList.add('fallback'); this._handoff(msg, question); }
        }
      };
      while (!completed) {
        const chunk = await reader.read();
        buffer += decoder.decode(chunk.value || new Uint8Array(), { stream: !chunk.done });
        buffer = buffer.replace(/\r\n/g, '\n');
        let cut;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, cut); buffer = buffer.slice(cut + 2);
          const payload = frame.split('\n').filter(x => x.startsWith('data:')).map(x => x.slice(5).trimStart()).join('\n');
          if (payload) event(JSON.parse(payload));
        }
        if (chunk.done) break;
      }
      if (!completed) throw new Error('Ответ прервался. Его полнота не подтверждена. Повторите вопрос или создайте обращение.');
    } catch (error) {
      renderAnswer(bubble, error.name === 'AbortError' ? 'Время ожидания истекло. Попробуйте позже или создайте обращение.' : String(error.message));
      msg.classList.add('fallback'); this._handoff(msg, question);
    } finally {
      clearTimeout(timer); if (reader) await reader.cancel().catch(() => {});
      this._loading(false); this.controller = null; this._scroll();
    }
  }

  _sources(msg, sources) {
    if (!sources.length) return;
    const details = document.createElement('details'); details.className = 'sources';
    const summary = document.createElement('summary'); summary.textContent = `Использованный контекст · ${sources.length}`; details.append(summary);
    for (const source of sources) {
      const url = safeLink(source.url); if (!url) continue;
      const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = source.title;
      const excerpt = document.createElement('blockquote'); excerpt.textContent = source.excerpt;
      const info = document.createElement('small'); info.textContent = source.reviewed_at ? `Версия ${source.revision} · проверено ${new Date(source.reviewed_at).toLocaleDateString('ru-RU')}` : 'Архивный источник: актуальность редактором не подтверждена';
      details.append(a, info, excerpt);
    }
    msg.append(details);
  }

  _feedback(msg, requestId) {
    if (!requestId) return;
    const actions = document.createElement('div'); actions.className = 'feedback';
    for (const [helpful, label] of [[true, 'Помогло'], [false, 'Не помогло']]) {
      const b = document.createElement('button'); b.textContent = label;
      b.onclick = async () => { try { await api('/feedback', { method: 'POST', body: JSON.stringify({ request_id: requestId, helpful }) }); actions.textContent = 'Спасибо за обратную связь'; } catch (e) { b.textContent = e.message; } }; actions.append(b);
    }
    msg.append(actions);
  }

  _handoff(msg, question) {
    if (msg.querySelector('.handoff')) return;
    const box = document.createElement('div'); box.className = 'handoff';
    const note = document.createElement('p'); note.textContent = 'По вашему нажатию текст этого вопроса будет сохранён в очереди сотрудника. Не отправляйте личные данные. Статус доступен в разделе «Обращения».';
    const b = document.createElement('button'); b.textContent = 'Создать обращение с этим вопросом';
    b.onclick = async () => { b.disabled = true; try { const ticket = await api('/tickets', { method: 'POST', body: JSON.stringify({ question }) }); box.textContent = `Обращение ${ticket.id} зарегистрировано. Ответ сотрудника появится в разделе «Обращения».`; } catch (e) { b.disabled = false; note.textContent = e.message; } };
    box.append(note, b); msg.append(box);
  }

  async _showPrivacySettings() {
    if (this.panel.querySelector('.privacy-overlay')) return;
    const overlay = document.createElement('div'); overlay.className = 'privacy-overlay';
    overlay.innerHTML = `<section role="dialog" aria-modal="true" aria-label="Настройки приватности"><h3>Ваши данные — ваш выбор</h3><p>Профили на этой странице вымышленные. Реальный ЛКС не подключён.</p><label><input type="checkbox" id="academic-consent"> Передавать курс и факультет помощнику</label><p class="privacy-mode"></p><p>Согласие сохраняется на сервере с датой и может быть отозвано здесь. Отзыв прекращает передачу профиля в новых запросах. Общие ответы доступны без согласия.</p><div class="dialog-actions"><button class="save-consent">Сохранить</button><button class="close-consent secondary">Закрыть</button></div><p role="status" class="consent-status"></p></section>`;
    this.panel.append(overlay); const checkbox = overlay.querySelector('input'); checkbox.checked = this.consent;
    overlay.querySelector('.privacy-mode').textContent = this.mode === 'prototype' ? 'В режиме прототипа вопрос и разрешённый профиль обрабатывает внешний LLM API. Используйте только вымышленные данные.' : 'Профиль используется для подготовки ответа в настроенном контуре генерации.';
    overlay.querySelector('.close-consent').onclick = () => overlay.remove();
    overlay.querySelector('.save-consent').onclick = async () => {
      const b = overlay.querySelector('.save-consent'); b.disabled = true;
      try { await this.ready; const saved = await api('/consent', { method: 'PUT', body: JSON.stringify({ academic: checkbox.checked }) }); this.consent = saved.academic; sessionStorage.setItem('neuroguide_privacy_seen', '1'); this.panel.querySelector('.privacy-banner')?.remove(); overlay.remove(); }
      catch (e) { overlay.querySelector('.consent-status').textContent = e.message; } finally { b.disabled = false; }
    };
    checkbox.focus();
  }
}

window.MireaChat = MireaChat;
