# Rust Workspace Rules (`rust/`)

Read [README.md](README.md), [docs/API.md](docs/API.md), and [docs/WORKSPACE.md](docs/WORKSPACE.md) before modifying contracts or handlers.

## Boundaries & Security Invariants

- **Contracts:** `proto/kankal/workspace/v1/workspace.proto` (user workspace API) and `proto/kankal/items/v1/items.proto` (OIDC M2M example). Run `make proto` after `.proto` edits.
- **Auth safety:**
  - Browser sessions use `HttpOnly; SameSite=Strict` cookies (`__Host-kankal_session` when `CookieSecurity::Secure` is active). Never emit `session_token` in `SignInResponse` unless `issue_bearer_token = true` AND no browser `Origin` / `Sec-Fetch-Site` headers are present.
  - When `Authorization` metadata is present, authenticate exclusively via `Bearer <64-hex>` without falling back to cookies.
  - Bound Argon2 `spawn_blocking` concurrency via semaphore and pre-charge per-email + per-IP login attempts before password verification (refunding on valid credentials).
- **Scale-to-zero & pool safety:** Never add background infinite `SELECT 1` polling loops that prevent serverless Postgres (Neon/Supabase) from suspending. Use lazy cached readiness checks (`<= 1` probe per 5s on demand), bounded `LIMIT` queries on all `SELECT` lists, and `statement_cache_capacity(0)` when connected through transaction poolers (`pgbouncer=true` or `-pooler`).
- **Zero-PII telemetry:** Emit fixed-outcome `tracing` events and OpenTelemetry `grpc.server.call.duration` histograms. Never log tokens, cookies, emails, passwords, item text, or raw `sqlx::Error` strings (log fixed error categories only). `unwrap()`, `dbg!`, `todo!`, and `println!` in library/service code are denied by Clippy and `check-guardrails.ts`.

## Verification

Run `make check-rust` from repo root (sets `CARGO_INCREMENTAL=0` and disables debug symbols to conserve disk):
```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```
