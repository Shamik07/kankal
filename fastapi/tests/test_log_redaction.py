"""Canary-string tests proving PII/secrets do not leak through FastAPI logs."""

from __future__ import annotations

import io
import logging
from typing import Any

from fastapi.testclient import TestClient

from kankal_ai.app import create_app
from kankal_ai.auth import Settings
from kankal_ai.provider import MockAIProvider


def test_child_loggers_and_unhandled_500_scrub_canaries() -> None:
    canary_key = "CANARY_SECRET_KEY_9f2a"
    canary_prompt = "CANARY_USER_PROMPT_7c1b"

    buf = io.StringIO()
    settings = Settings(
        env="test",
        oidc_issuer="http://127.0.0.1:9999",
        oidc_jwks_url="http://127.0.0.1:9999/jwks.json",
        oidc_audience="kankal-ai",
        allowed_subjects="sub-1",
        ai_mock=True,
        gemini_api_key="",
        gemini_model="gemini-3-flash-preview",
        max_concurrent_requests=2,
        max_body_bytes=65_536,
        otlp_endpoint=None,
    )
    app = create_app(settings=settings, provider=MockAIProvider())

    @app.get("/boom-test")
    async def boom() -> dict[str, Any]:
        raise RuntimeError(f"boom {canary_key} {canary_prompt}")

    # Redirect scrubbed logger handlers to our capture buffer.
    for logger_name in ("google_genai", "httpcore", "uvicorn.error"):
        target = logging.getLogger(logger_name)
        for handler in target.handlers:
            if isinstance(handler, logging.StreamHandler):
                handler.stream = buf

    # Emit warnings from descendant loggers (historically bypassed parent filters).
    logging.getLogger("google_genai._api_client").warning(
        "upstream failed key=%s prompt=%s", canary_key, canary_prompt
    )
    logging.getLogger("httpcore.http11").warning(
        "request header Authorization: Bearer %s", canary_key
    )
    logging.getLogger("uvicorn.error").error(
        "traceback containing %s and %s", canary_key, canary_prompt
    )

    with TestClient(app, raise_server_exceptions=False) as client:
        resp = client.get("/boom-test", headers={"X-Request-ID": "bad\r\nid"})
        assert resp.status_code == 500
        assert resp.json() == {"detail": "Internal service error"}
        req_id = resp.headers["X-Request-ID"]
        assert "\r" not in req_id and "\n" not in req_id

        # 401 from BodyLimitMiddleware must still carry X-Request-ID and X-AI-Provider.
        unauth = client.post("/v1/extract", json={"text": "hello"})
        assert unauth.status_code == 401
        assert "X-Request-ID" in unauth.headers
        assert unauth.headers["X-AI-Provider"] == "mock"

    captured = buf.getvalue()
    assert canary_key not in captured
    assert canary_prompt not in captured
    assert "upstream_client_warning" in captured
