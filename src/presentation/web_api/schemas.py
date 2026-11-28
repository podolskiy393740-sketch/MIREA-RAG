from datetime import datetime
from typing import Literal
from urllib.parse import urlsplit
from pydantic import BaseModel, ConfigDict, Field, field_validator


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class UserContextRequest(InputModel):
    course: int | None = Field(default=None, ge=1, le=6)
    faculty: str | None = Field(default=None, max_length=120)


class AskRequest(InputModel):
    question: str = Field(min_length=2, max_length=4000)
    user_context: UserContextRequest | None = None


class AskResponse(BaseModel):
    answer: str
    needs_human_fallback: bool
    sources: list[dict] = Field(default_factory=list)
    request_id: str


class ConsentInput(InputModel):
    academic: bool


class TicketInput(InputModel):
    question: str = Field(min_length=2, max_length=4000)


class TicketUpdate(InputModel):
    status: Literal["new", "in_progress", "closed"]
    assignee: str = Field(default="", max_length=120)
    response: str = Field(default="", max_length=8000)


class FeedbackInput(InputModel):
    request_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    helpful: bool


class SourceInput(InputModel):
    title: str = Field(min_length=3, max_length=240)
    url: str = Field(max_length=2000)
    topic: Literal["Общежитие", "Стипендии", "Оплата", "Документы"]
    content: str = Field(min_length=20, max_length=200000)
    revision: int | None = Field(default=None, ge=1)
    expires_at: datetime | None = None

    @field_validator("url")
    @classmethod
    def safe_url(cls, value):
        url = urlsplit(value)
        if url.scheme != "https" or not url.hostname or url.username or url.password:
            raise ValueError("Нужен HTTPS URL без логина и пароля")
        return value

    @field_validator("expires_at")
    @classmethod
    def timezone_required(cls, value):
        if value is not None and value.tzinfo is None:
            raise ValueError("Укажите часовой пояс срока действия")
        return value


class RevisionInput(InputModel):
    revision: int = Field(ge=1)


class RestoreInput(RevisionInput):
    version: int = Field(ge=1)
