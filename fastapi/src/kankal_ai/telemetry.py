"""Privacy-safe traces, metrics, and log sanitization for AI operations."""

import json
import logging
import sys

from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor


class _SafeFixedLog(logging.Filter):
    def __init__(self, event: str, signal: str) -> None:
        super().__init__()
        self.event = event
        self.signal = signal

    def filter(self, record: logging.LogRecord) -> bool:
        record.msg = json.dumps(
            {"event": self.event, "source": self.signal},
            separators=(",", ":"),
        )
        record.args = ()
        record.exc_info = None
        record.stack_info = None
        return True


def _ensure_handler_filter(
    target_logger: logging.Logger, event: str, signal: str
) -> None:
    if not target_logger.handlers:
        stream_handler = logging.StreamHandler(sys.stdout)
        stream_handler.setFormatter(logging.Formatter("%(message)s"))
        target_logger.addHandler(stream_handler)
    for existing_handler in target_logger.handlers:
        if not any(isinstance(f, _SafeFixedLog) for f in existing_handler.filters):
            existing_handler.addFilter(_SafeFixedLog(event, signal))


def _scrub_sensitive_loggers() -> None:
    for signal in ("trace", "metric"):
        name = f"opentelemetry.exporter.otlp.proto.http.{signal}_exporter"
        exporter_logger = logging.getLogger(name)
        _ensure_handler_filter(exporter_logger, "telemetry_export_issue", signal)
        exporter_logger.propagate = False

    # Prevent httpx / google-genai / uvicorn / starlette child loggers from echoing
    # URLs, keys, prompts, or raw exception tracebacks. Handler-level filters
    # execute on propagated records from descendant loggers; logger filters do not.
    for noisy in ("httpx", "httpcore", "google_genai", "uvicorn.error", "starlette"):
        lib_logger = logging.getLogger(noisy)
        if noisy in ("httpx", "httpcore", "google_genai"):
            lib_logger.setLevel(logging.WARNING)
        _ensure_handler_filter(lib_logger, "upstream_client_warning", noisy)
        lib_logger.propagate = False

    # Also protect any existing root handlers against accidental propagation.
    root_logger = logging.getLogger()
    for handler in root_logger.handlers:
        if not any(isinstance(f, _SafeFixedLog) for f in handler.filters):
            handler.addFilter(_SafeFixedLog("runtime_log", "root"))


class Telemetry:
    def __init__(self, endpoint: str | None) -> None:
        _scrub_sensitive_loggers()
        resource = Resource.create({"service.name": "kankal-ai"})
        self.traces = TracerProvider(resource=resource)
        if endpoint:
            self.traces.add_span_processor(
                BatchSpanProcessor(
                    OTLPSpanExporter(
                        endpoint=f"{endpoint.rstrip('/')}/v1/traces", timeout=3
                    ),
                    schedule_delay_millis=1000,
                )
            )
        readers = []
        if endpoint:
            readers.append(
                PeriodicExportingMetricReader(
                    OTLPMetricExporter(
                        endpoint=f"{endpoint.rstrip('/')}/v1/metrics", timeout=3
                    ),
                    export_interval_millis=1000,
                )
            )
        self.metrics = MeterProvider(resource=resource, metric_readers=readers)
        self.tracer = self.traces.get_tracer("kankal_ai")
        meter = self.metrics.get_meter("kankal_ai")
        self.requests = meter.create_counter("http.server.requests", unit="1")
        self.duration = meter.create_histogram("http.server.duration", unit="ms")
        self.inference = meter.create_counter("genai.client.calls", unit="1")
        self.tokens = meter.create_counter("genai.client.tokens", unit="token")

    def close(self) -> None:
        self.traces.shutdown()
        self.metrics.shutdown()
