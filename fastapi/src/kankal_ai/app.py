"""Async Gemini Interactions SSE streaming and structured extraction service."""

import asyncio
import json
import re
import time
import uuid
import weakref
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from opentelemetry.trace import Status, StatusCode
from pydantic import ValidationError
from scalar_fastapi import get_scalar_api_reference
from starlette.background import BackgroundTask

from kankal_ai.auth import JWKS, Settings, require_subject
from kankal_ai.contracts import (
    ExtractBriefRequest,
    ExtractBriefResponse,
    HealthResponse,
    StreamGenerateRequest,
)
from kankal_ai.limits import BodyLimitMiddleware
from kankal_ai.provider import AIProvider, GeminiProvider, MockAIProvider
from kankal_ai.telemetry import Telemetry

STATIC_DIR = Path(__file__).resolve().parent / "static"


def _build_provider(settings: Settings) -> AIProvider:
    if settings.ai_mock:
        return MockAIProvider(model=settings.gemini_model)
    api_key = settings.gemini_api_key_value
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is required")
    return GeminiProvider(
        api_key=api_key,
        model=settings.gemini_model,
    )


def _load_settings() -> Settings:
    try:
        return Settings()  # type: ignore[call-arg]
    except ValidationError as exc:
        fields = sorted(
            {
                ".".join(str(part) for part in err.get("loc", ())) or "settings"
                for err in exc.errors()
            }
        )
        joined = ", ".join(fields)
        raise RuntimeError(f"Invalid service configuration ({joined})") from None


_SAFE_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


def create_app(
    settings: Settings | None = None,
    provider: AIProvider | None = None,
) -> FastAPI:
    resolved = settings if settings is not None else _load_settings()
    ai_provider = provider or _build_provider(resolved)
    telemetry = Telemetry(resolved.otlp_endpoint)
    semaphore = asyncio.Semaphore(resolved.max_concurrent_requests)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(3.0),
            follow_redirects=False,
        ) as http_client:
            jwks = JWKS(resolved, http_client)
            try:
                await jwks.refresh()
            except RuntimeError:
                pass
            app.state.jwks = jwks
            app.state.provider = ai_provider
            app.state.telemetry = telemetry
            app.state.semaphore = semaphore
            try:
                yield
            finally:
                await ai_provider.aclose()
                telemetry.close()

    app = FastAPI(
        title="Kankal AI Service",
        version="0.2.0",
        docs_url=None,
        redoc_url=None,
        lifespan=lifespan,
    )
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    @app.exception_handler(RequestValidationError)
    async def handle_validation(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        safe_errors = [
            {
                "loc": [str(part) for part in item.get("loc", ())],
                "type": str(item.get("type", "validation_error")),
            }
            for item in exc.errors()
        ]
        return JSONResponse(
            status_code=422,
            content={"detail": "Invalid request payload", "errors": safe_errors},
        )

    @app.exception_handler(Exception)
    async def handle_unexpected(_request: Request, _exc: Exception) -> JSONResponse:
        return JSONResponse(
            status_code=500,
            content={"detail": "Internal service error"},
        )

    # Register BodyLimitMiddleware before `outcomes` so `outcomes` wraps it and
    # still records metrics and X-Request-ID/X-AI-Provider headers on 400/401/413.
    app.add_middleware(BodyLimitMiddleware, max_bytes=resolved.max_body_bytes)

    @app.middleware("http")
    async def outcomes(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        started = time.perf_counter()
        raw_req_id = request.headers.get("x-request-id", "").strip()
        request_id = (
            raw_req_id if _SAFE_REQUEST_ID_RE.match(raw_req_id) else uuid.uuid4().hex
        )
        request.state.request_id = request_id
        try:
            response = await call_next(request)
        except Exception:  # noqa: BLE001
            # Return sanitized 500 without letting raw exceptions propagate into
            # Uvicorn's traceback logger.
            response = JSONResponse(
                status_code=500,
                content={"detail": "Internal service error"},
            )
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        route = request.scope.get("route")
        route_path = getattr(route, "path", "unmatched")
        attrs: dict[str, str | int] = {
            "http.method": request.method,
            "http.route": str(route_path),
            "http.status_code": int(response.status_code),
        }
        telemetry.requests.add(1, attrs)
        telemetry.duration.record(elapsed_ms, attrs)
        response.headers["X-Request-ID"] = request_id
        response.headers["X-AI-Provider"] = ai_provider.name
        return response

    @app.get("/docs", include_in_schema=False)
    async def scalar_docs() -> HTMLResponse:
        return get_scalar_api_reference(
            openapi_url=app.openapi_url or "/openapi.json",
            title=app.title,
            scalar_js_url="/static/scalar.js",
            scalar_favicon_url="/static/favicon.svg",
        )

    @app.get("/live", response_model=HealthResponse)
    async def live() -> HealthResponse:
        return HealthResponse(status="ok")

    @app.get("/ready", response_model=HealthResponse)
    async def ready(request: Request, response: Response) -> HealthResponse:
        jwks: JWKS = request.app.state.jwks
        if not jwks.ready:
            try:
                await jwks.refresh()
            except RuntimeError:
                pass
        is_ready = jwks.ready and ai_provider.ready
        if not is_ready:
            response.status_code = 503
            return HealthResponse(status="not_ready")
        return HealthResponse(status="ready")

    @app.post("/v1/generate/stream")
    async def generate_stream(
        payload: StreamGenerateRequest,
        request: Request,
        _subject: Annotated[str, Depends(require_subject)],
    ) -> StreamingResponse:
        sem: asyncio.Semaphore = request.app.state.semaphore
        if sem.locked():
            raise HTTPException(status_code=503, detail="Inference capacity reached")
        await sem.acquire()
        released = False

        def release_once() -> None:
            nonlocal released
            if not released:
                released = True
                sem.release()

        async def event_generator() -> AsyncGenerator[str, None]:
            outcome = "completed"
            in_tokens = 0
            out_tokens = 0
            terminal_emitted = False
            try:
                with telemetry.tracer.start_as_current_span(
                    "genai.stream",
                    record_exception=False,
                    set_status_on_exception=False,
                ) as span:
                    span.set_attribute("genai.model", ai_provider.model_name)
                    span.set_attribute("genai.provider", ai_provider.name)
                    try:
                        async with asyncio.timeout(60.0):
                            async for event in ai_provider.stream_text(
                                prompt=payload.prompt,
                                system_instruction=payload.system_instruction,
                                max_output_tokens=payload.max_output_tokens,
                            ):
                                if terminal_emitted:
                                    break
                                if event.event == "delta":
                                    body = json.dumps(
                                        {"text": event.text}, separators=(",", ":")
                                    )
                                    yield f"event: delta\ndata: {body}\n\n"
                                elif event.event == "completed":
                                    terminal_emitted = True
                                    in_tokens = event.input_tokens
                                    out_tokens = event.output_tokens
                                    body = json.dumps(
                                        {
                                            "interaction_id": event.interaction_id,
                                            "input_tokens": in_tokens,
                                            "output_tokens": out_tokens,
                                        },
                                        separators=(",", ":"),
                                    )
                                    yield f"event: completed\ndata: {body}\n\n"
                            if not terminal_emitted:
                                raise RuntimeError("Incomplete upstream stream")
                    except (GeneratorExit, asyncio.CancelledError):
                        outcome = "cancelled"
                        raise
                    except BaseException:
                        span.set_status(Status(StatusCode.ERROR))
                        raise
            except TimeoutError:
                outcome = "timeout"
                if not terminal_emitted:
                    terminal_emitted = True
                    yield 'event: error\ndata: {"code":"timeout"}\n\n'
            except Exception:  # noqa: BLE001
                outcome = "error"
                if not terminal_emitted:
                    terminal_emitted = True
                    yield 'event: error\ndata: {"code":"upstream_error"}\n\n'
            finally:
                release_once()
                telemetry.inference.add(
                    1,
                    {
                        "genai.operation": "stream",
                        "genai.model": ai_provider.model_name,
                        "genai.outcome": outcome,
                    },
                )
                if in_tokens > 0:
                    telemetry.tokens.add(
                        in_tokens,
                        {"token_type": "input", "genai.model": ai_provider.model_name},
                    )
                if out_tokens > 0:
                    telemetry.tokens.add(
                        out_tokens,
                        {"token_type": "output", "genai.model": ai_provider.model_name},
                    )

        stream_iter = event_generator()

        async def close_stream_and_release() -> None:
            try:
                await stream_iter.aclose()
            finally:
                release_once()

        weakref.finalize(stream_iter, release_once)
        return StreamingResponse(
            stream_iter,
            media_type="text/event-stream",
            background=BackgroundTask(close_stream_and_release),
            headers={
                "Cache-Control": "no-cache",
                "X-Model-Name": ai_provider.model_name,
            },
        )

    @app.post("/v1/extract", response_model=ExtractBriefResponse)
    async def extract_brief(
        payload: ExtractBriefRequest,
        request: Request,
        _subject: Annotated[str, Depends(require_subject)],
    ) -> ExtractBriefResponse:
        sem: asyncio.Semaphore = request.app.state.semaphore
        if sem.locked():
            raise HTTPException(status_code=503, detail="Inference capacity reached")

        outcome = "completed"
        in_tokens = 0
        out_tokens = 0
        async with sem:
            try:
                with telemetry.tracer.start_as_current_span(
                    "genai.extract",
                    record_exception=False,
                    set_status_on_exception=False,
                ) as span:
                    span.set_attribute("genai.model", ai_provider.model_name)
                    span.set_attribute("genai.provider", ai_provider.name)
                    try:
                        async with asyncio.timeout(30.0):
                            (
                                brief,
                                in_tokens,
                                out_tokens,
                            ) = await ai_provider.extract_brief(
                                text=payload.text,
                                focus=payload.focus,
                            )
                    except asyncio.CancelledError:
                        outcome = "cancelled"
                        span.set_status(Status(StatusCode.ERROR))
                        raise
                    except BaseException:
                        span.set_status(Status(StatusCode.ERROR))
                        raise
            except TimeoutError as exc:
                outcome = "timeout"
                raise HTTPException(
                    status_code=504, detail="Upstream model timed out"
                ) from exc
            except Exception as exc:
                outcome = "error"
                raise HTTPException(
                    status_code=502, detail="Upstream model unavailable"
                ) from exc
            finally:
                telemetry.inference.add(
                    1,
                    {
                        "genai.operation": "extract",
                        "genai.model": ai_provider.model_name,
                        "genai.outcome": outcome,
                    },
                )
                if in_tokens > 0:
                    telemetry.tokens.add(
                        in_tokens,
                        {"token_type": "input", "genai.model": ai_provider.model_name},
                    )
                if out_tokens > 0:
                    telemetry.tokens.add(
                        out_tokens,
                        {"token_type": "output", "genai.model": ai_provider.model_name},
                    )

        req_id = str(getattr(request.state, "request_id", ""))
        return ExtractBriefResponse(
            request_id=req_id,
            model=ai_provider.model_name,
            brief=brief,
            input_tokens=in_tokens,
            output_tokens=out_tokens,
        )

    return app
