"""Typed request and structured-output Pydantic contracts for Kankal AI."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class StreamGenerateRequest(StrictModel):
    prompt: str = Field(min_length=1, max_length=32_000)
    system_instruction: str | None = Field(default=None, max_length=4_000)
    max_output_tokens: int = Field(default=1024, ge=16, le=8192)


class ExtractBriefRequest(StrictModel):
    text: str = Field(min_length=1, max_length=32_000)
    focus: str | None = Field(default=None, max_length=200)


class ActionItem(BaseModel):
    title: str = Field(description="Concise imperative next action.")
    priority: Literal["high", "medium", "low"] = Field(
        description="Relative urgency of the action."
    )


class BriefExtraction(BaseModel):
    summary: str = Field(description="One to two sentence plain-English summary.")
    actions: list[ActionItem] = Field(
        description="Ordered actionable tasks extracted from the text."
    )
    tags: list[str] = Field(description="Up to five short topic labels.")


class ExtractBriefResponse(StrictModel):
    request_id: str
    model: str
    brief: BriefExtraction
    input_tokens: int
    output_tokens: int


class HealthResponse(StrictModel):
    status: Literal["ok", "ready", "not_ready"]
