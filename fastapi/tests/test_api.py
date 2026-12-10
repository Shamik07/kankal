import json
import time
from collections.abc import AsyncIterator, Iterator

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from kankal_ai.app import create_app
from kankal_ai.auth import Settings
from kankal_ai.contracts import BriefExtraction
from kankal_ai.provider import StreamEvent


def test_health_and_offline_docs(client: tuple[TestClient, str, str]) -> None:
    app_client, _, _ = client
    assert app_client.get("/live").json() == {"status": "ok"}
    assert app_client.get("/ready").json() == {"status": "ready"}
    docs = app_client.get("/docs")
    assert docs.status_code == 200
    assert "/static/scalar.js" in docs.text
    assert app_client.get("/static/scalar.js").status_code == 200


def test_oidc_auth_and_pre_auth_body_guards(
    client: tuple[TestClient, str, str],
    identity: tuple[str, str, str],
) -> None:
    app_client, token, disallowed = client
    _, _, expired = identity

    assert app_client.post("/v1/extract", json={"text": "hello"}).status_code == 401
    assert (
        app_client.post(
            "/v1/extract",
            headers={"Authorization": f"Bearer {expired}"},
            json={"text": "hello"},
        ).status_code
        == 401
    )
    assert (
        app_client.post(
            "/v1/extract",
            headers={"Authorization": f"Bearer {disallowed}"},
            json={"text": "hello"},
        ).status_code
        == 403
    )

    # Validation error never echoes secret prompt text
    bad = app_client.post(
        "/v1/extract",
        headers={"Authorization": f"Bearer {token}"},
        json={"text": "", "unexpected_secret": "TOP_SECRET_PROMPT"},
    )
    assert bad.status_code == 422
    assert "TOP_SECRET_PROMPT" not in bad.text

    # Oversized body rejected with 413 (both Content-Length and chunked stream)
    huge = app_client.post(
        "/v1/extract",
        headers={"Authorization": f"Bearer {token}"},
        content=b"x" * 300_000,
    )
    assert huge.status_code == 413

    def oversized_chunks() -> Iterator[bytes]:
        for _ in range(6):
            yield b"x" * 60_000

    chunked_huge = app_client.post(
        "/v1/extract",
        headers={"Authorization": f"Bearer {token}"},
        content=oversized_chunks(),
    )
    assert chunked_huge.status_code == 413

    negative_len = app_client.post(
        "/v1/extract",
        headers={"Authorization": f"Bearer {token}", "Content-Length": "-1"},
        content=b"{}",
    )
    assert negative_len.status_code == 400


def test_production_forbids_mock_and_requires_api_key() -> None:
    base = {
        "oidc_issuer": "https://auth.example.com",
        "oidc_audience": "kankal-ai",
        "oidc_jwks_url": "https://auth.example.com/jwks",
        "allowed_subjects": "backend-a",
    }
    with pytest.raises(ValidationError):
        Settings(env="production", ai_mock=True, **base)  # type: ignore[arg-type]
    with pytest.raises(ValidationError):
        Settings(env="production", ai_mock=False, gemini_api_key=None, **base)  # type: ignore[arg-type]
    with pytest.raises(ValidationError) as secret_exc:
        Settings(
            env="production",
            ai_mock=False,
            gemini_api_key="SUPER_SECRET_GEMINI_KEY_VALUE",  # type: ignore[arg-type]
            oidc_issuer="https://auth.example.com",
            oidc_audience="   ",
            oidc_jwks_url="https://auth.example.com/jwks",
            allowed_subjects="backend-a",
        )
    assert "SUPER_SECRET_GEMINI_KEY_VALUE" not in str(secret_exc.value)


def test_sse_stream_and_structured_extract_with_telemetry(
    identity: tuple[str, str, str],
    collector: list[tuple[str, bytes]],
) -> None:
    token, _, _ = identity
    with TestClient(create_app()) as app_client:
        with app_client.stream(
            "POST",
            "/v1/generate/stream",
            headers={
                "Authorization": f"Bearer {token}",
                "X-Request-ID": "req-stream-1",
            },
            json={"prompt": "Summarize today's sprint launch checklist."},
        ) as stream_resp:
            assert stream_resp.status_code == 200
            assert stream_resp.headers["X-AI-Provider"] == "mock"
            assert stream_resp.headers["X-Model-Name"] == "gemini-4-hydrogen"
            raw_sse = "".join(stream_resp.iter_text())

        deltas = [
            json.loads(line.removeprefix("data: "))["text"]
            for line in raw_sse.splitlines()
            if line.startswith('data: {"text":')
        ]
        assert "".join(deltas) == "Mock streamed response."
        assert "event: completed" in raw_sse

        extract_resp = app_client.post(
            "/v1/extract",
            headers={"Authorization": f"Bearer {token}", "X-Request-ID": "req-ext-1"},
            json={
                "text": "Prepare customer onboarding deck and verify billing webhook.",
                "focus": "Onboarding",
            },
        )
        assert extract_resp.status_code == 200
        data = extract_resp.json()
        assert data["request_id"] == "req-ext-1"
        assert data["model"] == "gemini-4-hydrogen"
        assert "onboarding" in data["brief"]["tags"]
        assert len(data["brief"]["actions"]) >= 1
        assert data["output_tokens"] > 0

        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and len(collector) < 2:
            time.sleep(0.05)

    paths = {path for path, _ in collector}
    assert "/v1/traces" in paths
    assert "/v1/metrics" in paths
    combined = b"".join(payload for _, payload in collector)
    assert b"onboarding deck" not in combined
    assert json.dumps(data).startswith("{")


def test_sse_semaphore_releases_on_early_stream_close(
    identity: tuple[str, str, str],
) -> None:
    token, _, _ = identity
    settings = Settings(max_concurrent_requests=1)  # type: ignore[call-arg]
    with TestClient(create_app(settings=settings)) as app_client:
        for idx in range(3):
            with app_client.stream(
                "POST",
                "/v1/generate/stream",
                headers={"Authorization": f"Bearer {token}"},
                json={"prompt": f"Check permit release {idx}"},
            ) as stream_resp:
                assert stream_resp.status_code == 200
                # Close early after first line without exhausting iterator
                first_iter = stream_resp.iter_lines()
                assert next(first_iter)


def test_trace_exception_redaction_and_incomplete_stream_handling(
    identity: tuple[str, str, str],
    collector: list[tuple[str, bytes]],
) -> None:
    token, _, _ = identity
    events: list[str] = []

    class FaultyProvider:
        @property
        def name(self) -> str:
            return "faulty"

        @property
        def model_name(self) -> str:
            return "gemini-4-hydrogen"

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
            _ = (prompt, system_instruction, max_output_tokens)
            try:
                yield StreamEvent(event="delta", text="Partial ")
            finally:
                events.append("upstream_closed")

        async def extract_brief(
            self, *, text: str, focus: str | None
        ) -> tuple[BriefExtraction, int, int]:
            _ = (text, focus)
            raise RuntimeError("LEAKED_COMPLETION_SECRET_PAYLOAD")

        async def aclose(self) -> None:
            return None

    with TestClient(create_app(provider=FaultyProvider())) as app_client:
        failed_extract = app_client.post(
            "/v1/extract",
            headers={"Authorization": f"Bearer {token}"},
            json={"text": "Trigger failure"},
        )
        assert failed_extract.status_code == 502
        assert "LEAKED_COMPLETION_SECRET_PAYLOAD" not in failed_extract.text

        with app_client.stream(
            "POST",
            "/v1/generate/stream",
            headers={"Authorization": f"Bearer {token}"},
            json={"prompt": "Trigger incomplete stream"},
        ) as stream_resp:
            raw_sse = "".join(stream_resp.iter_text())
        assert "event: error" in raw_sse
        assert "event: completed" not in raw_sse
        assert "upstream_closed" in events

        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and not any(
            p == "/v1/traces" for p, _ in collector
        ):
            time.sleep(0.05)

    trace_bytes = b"".join(
        payload for path, payload in collector if path == "/v1/traces"
    )
    assert b"LEAKED_COMPLETION_SECRET_PAYLOAD" not in trace_bytes
