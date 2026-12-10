"""Tests for real GeminiProvider wire parsing and blocked-stream TCP disconnect."""

from __future__ import annotations

import asyncio
import http.server
import json
import socket
import threading
import time
from collections.abc import AsyncGenerator
from typing import Any

import httpx
import pytest
import uvicorn

from kankal_ai.app import create_app
from kankal_ai.provider import AIProvider, GeminiProvider, StreamEvent


class _FakeGeminiHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        return

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        payload = json.loads(raw.decode("utf-8"))
        if payload.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            frames = [
                "event: interaction.created\n"
                'data: {"event_type":"interaction.created",'
                '"interaction":{"id":"inter-1"}}\n\n',
                "event: step.delta\n"
                'data: {"event_type":"step.delta",'
                '"delta":{"type":"text","text":"Hello "}}\n\n',
                "event: step.delta\n"
                'data: {"event_type":"step.delta",'
                '"delta":{"type":"text","text":"world"}}\n\n',
                "event: interaction.completed\n"
                'data: {"event_type":"interaction.completed",'
                '"interaction":{"id":"inter-1","status":"completed",'
                '"usage":{"total_input_tokens":11,"total_output_tokens":7}}}\n\n',
            ]
            for frame in frames:
                self.wfile.write(frame.encode("utf-8"))
                self.wfile.flush()
            return

        body = json.dumps(
            {
                "id": "inter-2",
                "status": "completed",
                "steps": [
                    {
                        "type": "model_output",
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps(
                                    {
                                        "summary": "Parsed brief",
                                        "actions": [
                                            {
                                                "title": "Ship fix",
                                                "owner": "team",
                                                "priority": "high",
                                            }
                                        ],
                                        "tags": ["hardening"],
                                    }
                                ),
                            }
                        ],
                    }
                ],
                "usage": {"total_input_tokens": 19, "total_output_tokens": 23},
            }
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def test_gemini_provider_against_fake_http_upstream() -> None:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _FakeGeminiHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    async def exercise() -> None:
        from google import genai
        from google.genai import types

        provider = GeminiProvider(
            api_key="test-key",
            model="gemini-3-flash-preview",
        )
        # Redirect the underlying SDK client to our local fake upstream.
        provider._client = genai.Client(
            api_key="test-key",
            http_options=types.HttpOptions(
                base_url=f"http://127.0.0.1:{port}",
                timeout=5_000,
                retry_options=types.HttpRetryOptions(attempts=1),
            ),
        )
        try:
            events: list[StreamEvent] = []
            async for ev in provider.stream_text(
                prompt="Say hello",
                system_instruction=None,
                max_output_tokens=64,
            ):
                events.append(ev)
            deltas = [e.text for e in events if e.event == "delta"]
            completed = [e for e in events if e.event == "completed"]
            assert "".join(deltas) == "Hello world"
            assert len(completed) == 1
            assert completed[0].interaction_id == "inter-1"
            assert completed[0].input_tokens == 11
            assert completed[0].output_tokens == 7

            brief, in_tok, out_tok = await provider.extract_brief(
                text="Some notes",
                focus=None,
            )
            assert brief.summary == "Parsed brief"
            assert len(brief.actions) == 1
            assert in_tok == 19
            assert out_tok == 23
        finally:
            await provider.aclose()

    try:
        asyncio.run(exercise())
    finally:
        server.shutdown()
        server.server_close()


class _BlockingStreamProvider(AIProvider):
    name = "blocking-mock"
    model_name = "mock-blocking"
    ready = True

    def __init__(self) -> None:
        self.started = asyncio.Event()
        self.release_block = asyncio.Event()
        self.call_count = 0

    async def aclose(self) -> None:
        return

    async def stream_text(
        self,
        *,
        prompt: str,
        system_instruction: str | None,
        max_output_tokens: int,
    ) -> AsyncGenerator[StreamEvent, None]:
        _ = (prompt, system_instruction, max_output_tokens)
        self.call_count += 1
        yield StreamEvent(event="delta", text="first ")
        if self.call_count == 1:
            self.started.set()
            # Block until cancelled by client TCP disconnect.
            await self.release_block.wait()
        yield StreamEvent(
            event="completed",
            interaction_id="ok-2",
            input_tokens=3,
            output_tokens=4,
        )

    async def extract_brief(self, *, text: str, focus: str | None) -> Any:
        raise NotImplementedError


def test_blocked_sse_tcp_disconnect_releases_semaphore(
    identity: tuple[str, str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    token, _, _ = identity
    monkeypatch.setenv("KANKAL_MAX_CONCURRENT_REQUESTS", "1")
    provider = _BlockingStreamProvider()
    app = create_app(provider=provider)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    try:
        for _ in range(50):
            try:
                if (
                    httpx.get(f"http://127.0.0.1:{port}/ready", timeout=1.0).status_code
                    == 200
                ):
                    break
            except httpx.HTTPError:
                pass
            time.sleep(0.1)
        else:
            pytest.fail("uvicorn test server did not become ready")

        headers = {"Authorization": f"Bearer {token}"}

        # 1. Open SSE stream and close the raw TCP connection while blocked mid-stream.
        with httpx.Client(timeout=5.0) as client:
            with client.stream(
                "POST",
                f"http://127.0.0.1:{port}/v1/generate/stream",
                headers=headers,
                json={"prompt": "block me"},
            ) as resp:
                assert resp.status_code == 200
                chunk = next(resp.iter_lines())
                assert chunk.startswith("event: delta")
            # Exiting context closes the TCP socket while the server is blocked.

        # 2. Allow Uvicorn to propagate CancelledError and release the single permit.
        recovered = False
        for _ in range(30):
            r = httpx.post(
                f"http://127.0.0.1:{port}/v1/generate/stream",
                headers=headers,
                json={"prompt": "second request"},
                timeout=5.0,
            )
            if r.status_code == 200 and "event: completed" in r.text:
                recovered = True
                break
            time.sleep(0.1)
        assert recovered, (
            "Semaphore permit was not recovered after TCP client disconnect"
        )
    finally:
        server.should_exit = True
        thread.join(timeout=5.0)
