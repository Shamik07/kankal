# Kankal

Kankal is an agent-first full-stack starter launchpad with mechanical anti-drift guardrails, a 60-second project cloner, and five cohesive workspaces.

## Quick Commands

```sh
make install-hooks                                                    # Enable fast <2s git pre-commit guardrails
make check                                                            # Run guardrails + all workspace checks
make dev                                                              # Boot local PostgreSQL, seed demo user, and run Rust + Web
make proto                                                            # Regenerate Connect/Protobuf web bindings from rust/proto/
make new ARGS='--name Acme --org com.acme --stacks web,rust,fastapi --out ~/Work/Acme'
```

## Workspaces

- **[Vite Web Starter](web/README.md) (`web/`):** React 19, TypeScript, Tailwind v4 (WCAG AA light/dark tokens + container-query skeletons), shadcn/ui, `/ui` showcase, Storybook, and Playwright + `axe-core` across desktop, mobile, and 320px viewports. Connects to `rust/` via ConnectRPC gRPC-Web.
- **[Flutter Starter](flutter/README.md) (`flutter/`):** Flutter 3.44.6 (FVM), Stacked ViewModels, protected named routes, `kankal_ui` Material 3 package with Widgetbook, offline mocks by default, and live Connect JSON + Bearer auth to `rust/` via `--dart-define=KANKAL_API_URL=http://127.0.0.1:50051`.
- **[Rust Workspace & gRPC Starter](rust/README.md) (`rust/`):** Tonic gRPC, gRPC-Web, Connect Unary JSON, and HTTP `/live` + `/ready` probes on one port. Provides PostgreSQL-backed sessions (`__Host-` `HttpOnly` cookies for web, opt-in Bearer tokens for native clients), scale-to-zero DB pooling, and a separate OIDC M2M `ItemsService` example.
- **[FastAPI Gemini AI Starter](fastapi/README.md) (`fastapi/`):** Async FastAPI service using `google-genai` (`gemini-4-hydrogen`) for SSE text streaming (`POST /v1/generate/stream`) and Pydantic structured extraction (`POST /v1/extract`), with OIDC service auth, OTLP token telemetry, offline Scalar docs, and a test-only mock adapter.
- **[Go REST API Starter](go/README.md) (`go/`):** Minimal Gin M2M HTTP service with constant-time bearer auth, embedded OpenAPI 3.1 + Scalar docs, in-memory default storage, and optional PostgreSQL 18.6 persistence via Goose migrations.

## Production Same-Origin Proxy

[Caddyfile](Caddyfile) and [web/Dockerfile](web/Dockerfile) serve compiled `web/dist` SPA assets and reverse-proxy `/kankal.workspace.v1.WorkspaceService/*` to `rust/` under one origin; [compose.yaml](compose.yaml) orchestrates PostgreSQL and optional container smoke runs.
