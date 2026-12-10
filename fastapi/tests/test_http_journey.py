"""A real loopback HTTP journey verifying SSE streaming and structured extraction."""

import socket
import time
from threading import Thread

import httpx
import uvicorn


def test_signed_backend_can_stream_and_extract_over_http(
    identity: tuple[str, str, str],
) -> None:
    token, _, _ = identity
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]

    config = uvicorn.Config(
        "kankal_ai.app:create_app",
        factory=True,
        host="127.0.0.1",
        port=port,
        access_log=False,
        log_config=None,
    )
    server = uvicorn.Server(config)
    thread = Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(100):
            if server.started:
                break
            if not thread.is_alive():
                raise AssertionError("Loopback service stopped during startup")
            time.sleep(0.05)
        else:
            raise AssertionError("Loopback service did not start")

        with httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=5) as client:
            assert client.get("/ready").status_code == 200
            with client.stream(
                "POST",
                "/v1/generate/stream",
                headers={"Authorization": f"Bearer {token}"},
                json={"prompt": "Write a three-word status check."},
            ) as stream_res:
                assert stream_res.status_code == 200
                sse_text = "".join(stream_res.iter_text())
                assert "event: completed" in sse_text

            extract_res = client.post(
                "/v1/extract",
                headers={"Authorization": f"Bearer {token}"},
                json={"text": "Ship Kankal 2.0 guardrails today."},
            )
            assert extract_res.status_code == 200
            assert extract_res.json()["brief"]["actions"][0]["priority"] == "high"
    finally:
        server.should_exit = True
        thread.join(timeout=10)
        assert not thread.is_alive()
