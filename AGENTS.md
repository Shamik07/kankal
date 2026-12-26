# Kankal Project Guide

Read this file first, then read the `AGENTS.md` inside the workspace you are editing. Follow [STYLE.md](STYLE.md) for formatter and linter commands.

## Workspace Routing Table

| Workspace | Purpose | Rules & Boundaries | Verification Command |
| :--- | :--- | :--- | :--- |
| `web/` | Vite + React 19 + ConnectRPC SPA | [web/AGENTS.md](web/AGENTS.md), [web/PRODUCT.md](web/PRODUCT.md), [web/DESIGN.md](web/DESIGN.md) | `make check-web` |
| `flutter/` | Flutter 3.44.6 + Stacked + `kankal_ui` | [flutter/AGENTS.md](flutter/AGENTS.md), [flutter/PRODUCT.md](flutter/PRODUCT.md), [flutter/DESIGN.md](flutter/DESIGN.md) | `make check-flutter` |
| `rust/` | Tonic gRPC / gRPC-Web / Connect JSON + PostgreSQL | [rust/AGENTS.md](rust/AGENTS.md), [rust/README.md](rust/README.md), [rust/docs/WORKSPACE.md](rust/docs/WORKSPACE.md) | `make check-rust` |
| `go/` | Gin REST M2M API + OpenAPI/Scalar + PostgreSQL | [go/AGENTS.md](go/AGENTS.md), [go/README.md](go/README.md) | `make check-go` |
| `fastapi/` | FastAPI + Gemini (`google-genai`) SSE & Structured Output | [fastapi/AGENTS.md](fastapi/AGENTS.md), [fastapi/README.md](fastapi/README.md) | `make check-fastapi` |

## Universal Guardrails

Rules 1–4 are checked mechanically by `make check-guardrails` and `make check-contracts`; rules 5–7 are workflow standards verified during implementation and review:

1. **Draw inside layer boundaries:** Never import API transport clients directly into UI screens or presentation packages. Never import feature/app code into reusable UI packages (`web/src/components/` or `flutter/packages/kankal_ui/`).
2. **Zero-PII fixed-outcome diagnostics:** Never log credentials, bearer/cookie tokens, email addresses, OTP codes, item/prompt contents, raw URLs, or raw exception messages. Use each workspace's structured diagnostics helper (`diagnostics.record`, `tracing`, `slog`) and ban raw `console.*`, `print`, `fmt.Print*`, or `println!`.
3. **Contract-first codegen:** Never hand-edit generated files (`web/src/api/gen/**`). After changing `.proto` contracts, run `make proto` and pass `make check-contracts`. Keep `go/docs/openapi.json` synced with Go routes.
4. **Design tokens by default:** Feature screens must use semantic theme tokens from `DESIGN.md` (`bg-card`, `text-muted-foreground`, `Theme.of(context).colorScheme.*`), not raw hex/RGB literals or arbitrary Tailwind palette colors (`bg-blue-500`, `bg-[#...]`). Creative bespoke pitch screens may opt out via a file-header comment `pitch-mode: allow-custom-tokens` **only** when the human owner sets `"pitchMode": true` in [kankal.json](kankal.json). Agents must never toggle `kankal.json` to bypass token checks.
5. **Red-green TDD without test bloat:** Write one focused test at the owning boundary first, confirm it fails for the intended reason, implement the smallest complete change, and never report checks as passed unless executed with zero skips.
6. **Fast & integration gates:** Run `make check` (fast offline guardrails, contracts, and workspace checks) and, when touching DB/persistence code, `make check-integration` (disposable PostgreSQL databases). Install `.githooks/pre-commit` via `make install-hooks`.
7. **MacBook-first CI (zero GitHub credit burn):** Keep all `.github/workflows/*.yml` triggers strictly `workflow_dispatch:` (zero automatic `push`/`pull_request` runs) and never install self-hosted CI runners on production VPSs. Run `make verify-release` locally before deploying to run diff-aware parallel checks and record a verified-commit receipt.
