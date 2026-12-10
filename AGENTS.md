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

## Universal Guardrails (Enforced Mechanically by `make check-guardrails`)

1. **Draw inside layer boundaries:** Never import API transport clients directly into UI screens or presentation packages. Never import feature/app code into reusable UI packages (`web/src/components/` or `flutter/packages/kankal_ui/`).
2. **Zero-PII fixed-outcome diagnostics:** Never log credentials, bearer/cookie tokens, email addresses, OTP codes, item/prompt contents, raw URLs, or raw exception messages. Use each workspace's structured diagnostics helper (`diagnostics.record`, `tracing`, `slog`) and ban raw `console.*`, `print`, `fmt.Print*`, or `println!`.
3. **Contract-first codegen:** Never hand-edit generated files (`web/src/api/gen/**`). After changing `.proto` contracts or HTTP routes, run `make proto` / update `openapi.json` and pass `make check-contracts`.
4. **Design tokens by default:** Feature screens must use semantic theme tokens from `DESIGN.md` (`bg-card`, `text-muted-foreground`, `Theme.of(context).colorScheme.*`), not raw hex/RGB literals or arbitrary Tailwind palette colors (`bg-blue-500`, `bg-[#...]`). Creative bespoke pitch screens may opt out via a file-header comment `pitch-mode: allow-custom-tokens` **only** when the human owner sets `"pitchMode": true` in [kankal.json](kankal.json). Agents must never toggle `kankal.json` to bypass token checks.
5. **Red-green TDD without test bloat:** Write one focused test at the owning boundary first, confirm it fails for the intended reason, implement the smallest complete change, and never report checks as passed unless executed with zero skips.
6. **Single-command gate:** Run `make check-guardrails` and the relevant `make check-<workspace>` target before finishing any task. Install `.githooks/pre-commit` via `make install-hooks`.
