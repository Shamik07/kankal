SHELL := /bin/sh
export CARGO_INCREMENTAL ?= 0
export CARGO_PROFILE_DEV_DEBUG ?= 0
export CARGO_PROFILE_TEST_DEBUG ?= 0

.PHONY: help check check-guardrails check-contracts check-web check-flutter check-rust check-go check-fastapi proto dev new install-hooks

help:
	@printf "Kankal 2.0 Commands:\n"
	@printf "  make check             Run guardrails + all present workspace checks\n"
	@printf "  make check-guardrails  Run fast anti-drift boundary, token, and doc checks\n"
	@printf "  make check-contracts   Verify generated Protobuf and OpenAPI contracts have no drift\n"
	@printf "  make check-web         Lint, typecheck, unit test, and build web/\n"
	@printf "  make check-flutter     Format, analyze, and unit/widget test flutter/\n"
	@printf "  make check-rust        Format, clippy, and isolated gRPC tests for rust/\n"
	@printf "  make check-go          Format, vet, OpenAPI check, and race tests for go/\n"
	@printf "  make check-fastapi     Ruff, strict mypy, and zero-skip pytest for fastapi/\n"
	@printf "  make proto             Regenerate web Connect/Protobuf bindings from rust/proto/\n"
	@printf "  make dev               Boot local PostgreSQL, seed demo user, and run Rust + Web\n"
	@printf "  make new               Scaffold a renamed project (pass ARGS='--name Acme ...')\n"
	@printf "  make install-hooks     Configure Git to run .githooks/pre-commit\n"

install-hooks:
	chmod +x .githooks/pre-commit
	git config core.hooksPath .githooks

check-guardrails:
	bun test scripts/check-guardrails.test.ts
	bun scripts/check-guardrails.ts

proto:
	bun scripts/proto-gen.ts

check-contracts:
	bun scripts/proto-gen.ts --check

check-web:
	@if [ -d web ]; then cd web && bun run lint && bun run typecheck && bun run test && bun run build; fi

check-flutter:
	@if [ -d flutter ]; then cd flutter && \
		fvm dart format --output=none --set-exit-if-changed lib test integration_test packages/*_ui/lib packages/*_ui/test packages/*_ui/example/lib && \
		fvm flutter analyze && \
		for pkg in packages/*_ui; do fvm dart analyze "$$pkg"; done && \
		fvm flutter test && \
		for pkg in packages/*_ui; do fvm flutter test "$$pkg/test"; done; \
	fi

check-rust:
	@if [ -d rust ]; then cd rust && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked; fi

check-go:
	@if [ -d go ]; then cd go && gofmt_out=$$(gofmt -l .) && test -z "$$gofmt_out" && go vet ./... && go test -race -count=1 ./...; fi

check-fastapi:
	@if [ -d fastapi ]; then cd fastapi && uv run --locked ruff format --check src tests && uv run --locked ruff check src tests && uv run --locked mypy && uv run --locked pytest -q; fi

check: check-guardrails check-contracts check-web check-rust check-go check-fastapi check-flutter

dev:
	bun scripts/dev.ts

new:
	bun scripts/new-project.ts $(ARGS)
