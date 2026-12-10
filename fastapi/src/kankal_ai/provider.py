"""Async Gemini Interactions provider and deterministic offline mock adapter."""

from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any, Protocol

from google import genai
from google.genai import types

from kankal_ai.contracts import ActionItem, BriefExtraction


@dataclass(frozen=True)
class StreamEvent:
    event: str
    text: str = ""
    interaction_id: str = ""
    input_tokens: int = 0
    output_tokens: int = 0


class AIProvider(Protocol):
    @property
    def name(self) -> str: ...

    @property
    def model_name(self) -> str: ...

    @property
    def ready(self) -> bool: ...

    def stream_text(
        self,
        *,
        prompt: str,
        system_instruction: str | None,
        max_output_tokens: int,
    ) -> AsyncIterator[StreamEvent]: ...

    async def extract_brief(
        self, *, text: str, focus: str | None
    ) -> tuple[BriefExtraction, int, int]: ...

    async def aclose(self) -> None: ...


class GeminiProvider:
    def __init__(self, *, api_key: str, model: str) -> None:
        self._model = model
        self._client = genai.Client(
            api_key=api_key,
            http_options=types.HttpOptions(
                timeout=60_000,
                retry_options=types.HttpRetryOptions(attempts=3),
            ),
        )

    @property
    def name(self) -> str:
        return "gemini"

    @property
    def model_name(self) -> str:
        return self._model

    @property
    def ready(self) -> bool:
        return True

    async def stream_text(
        self,
        *,
        prompt: str,
        system_instruction: str | None,
        max_output_tokens: int,
    ) -> AsyncIterator[StreamEvent]:
        kwargs: dict[str, Any] = {
            "model": self._model,
            "input": prompt,
            "generation_config": {"max_output_tokens": max_output_tokens},
            "store": False,
            "stream": True,
        }
        if system_instruction:
            kwargs["system_instruction"] = system_instruction

        interaction_id = ""
        input_tokens = 0
        output_tokens = 0
        completed_seen = False

        async with await self._client.aio.interactions.create(**kwargs) as stream:
            async for raw_event in stream:
                event_type = getattr(raw_event, "event_type", "")
                if event_type == "error":
                    raise RuntimeError("Upstream stream error")
                if event_type == "interaction.status_update":
                    status = str(getattr(raw_event, "status", "") or "").lower()
                    if status in {"failed", "cancelled", "canceled", "error"}:
                        raise RuntimeError("Upstream interaction failed")
                elif event_type == "interaction.created":
                    interaction = getattr(raw_event, "interaction", None)
                    interaction_id = str(getattr(interaction, "id", "") or "")
                elif event_type == "step.delta":
                    delta = getattr(raw_event, "delta", None)
                    if getattr(delta, "type", "") == "text":
                        piece = str(getattr(delta, "text", "") or "")
                        if piece:
                            yield StreamEvent(event="delta", text=piece)
                elif event_type == "interaction.completed":
                    interaction = getattr(raw_event, "interaction", None)
                    interaction_status = str(
                        getattr(interaction, "status", "") or ""
                    ).lower()
                    if interaction_status in {
                        "failed",
                        "cancelled",
                        "canceled",
                        "error",
                    }:
                        raise RuntimeError("Upstream interaction failed")
                    interaction_id = str(
                        getattr(interaction, "id", "") or interaction_id
                    )
                    usage = getattr(interaction, "usage", None)
                    input_tokens = int(getattr(usage, "total_input_tokens", 0) or 0)
                    output_tokens = int(getattr(usage, "total_output_tokens", 0) or 0)
                    completed_seen = True

        if not completed_seen:
            raise RuntimeError("Upstream stream ended before completion")

        yield StreamEvent(
            event="completed",
            interaction_id=interaction_id,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
        )

    async def extract_brief(
        self, *, text: str, focus: str | None
    ) -> tuple[BriefExtraction, int, int]:
        instruction = (
            "Extract a concise summary, actionable next steps, and up to five tags."
        )
        if focus:
            instruction = f"{instruction} Focus area: {focus}."
        interaction = await self._client.aio.interactions.create(
            model=self._model,
            input=text,
            system_instruction=instruction,
            response_format={
                "type": "text",
                "mime_type": "application/json",
                "schema": BriefExtraction.model_json_schema(),
            },
            store=False,
        )
        raw_json = str(getattr(interaction, "output_text", "") or "{}")
        brief = BriefExtraction.model_validate_json(raw_json)
        usage = getattr(interaction, "usage", None)
        in_tok = int(getattr(usage, "total_input_tokens", 0) or 0)
        out_tok = int(getattr(usage, "total_output_tokens", 0) or 0)
        return brief, in_tok, out_tok

    async def aclose(self) -> None:
        await self._client.aio.aclose()
        self._client.close()


class MockAIProvider:
    def __init__(self, *, model: str = "gemini-4-hydrogen") -> None:
        self._model = model

    @property
    def name(self) -> str:
        return "mock"

    @property
    def model_name(self) -> str:
        return self._model

    @property
    def ready(self) -> bool:
        return True

    async def stream_text(
        self,
        *,
        prompt: str,
        system_instruction: str | None,
        max_output_tokens: int,
    ) -> AsyncIterator[StreamEvent]:
        _ = (system_instruction, max_output_tokens)
        words = max(1, len(prompt.split()))
        yield StreamEvent(event="delta", text="Mock ")
        yield StreamEvent(event="delta", text="streamed ")
        yield StreamEvent(event="delta", text="response.")
        yield StreamEvent(
            event="completed",
            interaction_id="mock_interaction_1",
            input_tokens=words,
            output_tokens=3,
        )

    async def extract_brief(
        self, *, text: str, focus: str | None
    ) -> tuple[BriefExtraction, int, int]:
        words = max(1, len(text.split()))
        tag = focus.strip().lower().replace(" ", "-") if focus else "workspace"
        brief = BriefExtraction(
            summary="Structured summary generated by the offline mock provider.",
            actions=[
                ActionItem(title="Review extracted brief", priority="high"),
                ActionItem(title="Confirm next milestone", priority="medium"),
            ],
            tags=[tag, "automated"],
        )
        return brief, words, 18

    async def aclose(self) -> None:
        return None
