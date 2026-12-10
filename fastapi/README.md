# Kankal FastAPI AI Starter

Async FastAPI service for Gemini (`google-genai` Interactions API) server-sent event (SSE) streaming and Pydantic structured JSON extraction, protected by RS256 OIDC service tokens and privacy-safe OpenTelemetry instrumentation.

## Capabilities

- `POST /v1/generate/stream`: Streams `text/event-stream` (`event: delta` and `event: completed` with token counts) using `gemini-4-hydrogen` (`KANKAL_GEMINI_MODEL`), holding an async concurrency permit across the full stream lifecycle.
- `POST /v1/extract`: Uses Gemini Interactions `response_format` JSON Schema + Pydantic validation (`BriefExtraction`) to extract structured summaries, prioritized action items, and tags.
- `GET /live`, `GET /ready`, and offline Scalar API documentation at `GET /docs`.
- Offline test & development mode (`KANKAL_ENV=development` or `test` with `KANKAL_AI_MOCK=true`); production mode (`KANKAL_ENV=production`) fails closed if `KANKAL_AI_MOCK=true` or `GEMINI_API_KEY` is missing.

## Verification

```sh
uv run --locked ruff format --check src tests
uv run --locked ruff check src tests
uv run --locked mypy
uv run --locked pytest -q
```
