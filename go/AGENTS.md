# Go Workspace Rules (`go/`)

Read [README.md](README.md), [docs/API.md](docs/API.md), and [docs/SCHEMA.md](docs/SCHEMA.md) before changing routes or storage.

## Boundaries & Security Invariants

- **Contract:** `docs/openapi.json` (embedded at `/openapi.json`, Scalar UI at `/docs`). Update and lint `docs/openapi.json` whenever routes or payloads change.
- **Auth & validation:** Require `KANKAL_BEARER_TOKEN` (`>= 32` bytes) verified via SHA-256 + `subtle.ConstantTimeCompare` at the HTTP boundary before reading request bodies (`1 MiB` max, `DisallowUnknownFields()`).
- **Storage:** Keep `MemoryStore` safe under `go test -race` and bound `PostgresStore` queries with 5s context timeouts and explicit `LIMIT` clauses. Run migrations against isolated test databases only (`KANKAL_TEST_DATABASE_URL`).
- **Zero-PII logging:** Always construct the router with `gin.New()` (never `gin.Default()`, which logs raw URLs). Log fixed outcomes via `slog` only (`fmt.Print*`, `log.Print*`, and `println` are banned in non-test `.go` files).

## Verification

Run `make check-go` from repo root, or inside `go/`:
```sh
gofmt_output=$(gofmt -l .) && test -z "$gofmt_output"
go vet ./...
go test -race -count=1 ./...
```
