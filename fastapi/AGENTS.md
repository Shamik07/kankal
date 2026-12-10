# FastAPI AI Workspace Rules (`fastapi/`)

Read [README.md](README.md) and [docs/API.md](docs/API.md) before changing AI routes, schemas, or auth.

## Boundaries & Security Invariants

- **SDK & Models:** Use the official `google-genai` SDK (`>= 3.8.0`) Interactions API (`client.aio.interactions.create`) with default model `gemini-4-hydrogen` (overridable via `KANKAL_GEMINI_MODEL`). Never import deprecated `google-generativeai` or legacy `gemini-1.5-*` / `gemini-2.0-*` / `gemini-2.5-*` models.
- **Async concurrency & SSE safety:** An accepted stream owns its `asyncio.Semaphore` capacity permit until completion, failure, or client disconnect (including when iteration never starts), enforced via `release_once()` in the generator's `finally`, `BackgroundTask`, and `weakref.finalize`, with an explicit `asyncio.timeout` and OTel inference span inside the generator — never in a FastAPI `yield` dependency (which exits before streaming begins).
- **Auth & input limits:** Verify OIDC RS256 bearer tokens (`auth.py`) and reject oversized `Content-Length` headers before buffering request bodies. Enforce strict Pydantic `Field(max_length=...)` limits.
- **Mock guard:** `KANKAL_AI_MOCK=true` is permitted only when `KANKAL_ENV` is `development` or `test`; production startup fails closed without `GEMINI_API_KEY`.
- **Zero-PII telemetry:** Record fixed outcomes, latency, and token counts (`input_tokens`, `output_tokens`) via OpenTelemetry. Never log prompts, completions, API keys, JWTs, or raw upstream exception messages (`print` and blind `except Exception` are denied by Ruff `T20`/`BLE`).

## Verification

Run `make check-fastapi` from repo root, or inside `fastapi/`:
```sh
uv run --locked ruff format --check src tests
uv run --locked ruff check src tests
uv run --locked mypy
uv run --locked pytest -q
```
