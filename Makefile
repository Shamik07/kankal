SHELL := /bin/sh
export CARGO_INCREMENTAL ?= 0
export CARGO_PROFILE_DEV_DEBUG ?= 0
export CARGO_PROFILE_TEST_DEBUG ?= 0

.PHONY: help check check-integration check-guardrails check-contracts check-web check-flutter check-rust check-go check-fastapi verify-release proto dev new install-hooks

help:
	@printf "Kankal 2.0 Commands:\n"
	@printf "  make check              Run fast offline guardrails, contracts, and workspace checks\n"
	@printf "  make check-integration  Run Rust and Go PostgreSQL tests against disposable databases\n"
	@printf "  make check-guardrails   Run fast anti-drift boundary, token, and doc checks\n"
	@printf "  make check-contracts    Verify Web workspace Protobuf bindings have no drift\n"
	@printf "  make check-web          Lint, typecheck, unit test, and build web/\n"
	@printf "  make check-flutter      Format, analyze (including example), and test flutter/\n"
	@printf "  make check-rust         Format, clippy, and unit/journey tests for rust/\n"
	@printf "  make check-go           Format, vet, and race tests for go/\n"
	@printf "  make check-fastapi      Ruff, strict mypy, and zero-skip pytest for fastapi/\n"
	@printf "  make verify-release     Run diff-aware parallel MacBook checks + gitleaks receipt\n"
	@printf "  make proto              Regenerate web Connect/Protobuf bindings from rust/proto/\n"
	@printf "  make dev                Boot local PostgreSQL, seed demo user, and run Rust + Web\n"
	@printf "  make new                Scaffold a renamed project (pass ARGS='--name Acme ...')\n"
	@printf "  make install-hooks      Configure Git to run .githooks/pre-commit\n"

install-hooks:
	chmod +x .githooks/pre-commit
	git config core.hooksPath .githooks

check-guardrails:
	bun test scripts/check-guardrails.test.ts
	bun scripts/check-guardrails.ts

check-integration:
	bun scripts/run-db-tests.ts

proto:
	bun scripts/proto-gen.ts

check-contracts:
	bun scripts/proto-gen.ts --check

check-web:
	@if [ -d web ]; then cd web && bun run lint && bun run typecheck && bun run test && bun run build; fi

check-flutter:
	@if [ -d flutter ]; then cd flutter && \
		for pkg in packages/*_ui; do \
			(cd "$$pkg/example" && fvm flutter pub get --enforce-lockfile >/dev/null 2>&1 || fvm flutter pub get >/dev/null) || exit 1; \
		done && \
		fvm dart format --output=none --set-exit-if-changed lib test integration_test packages/*_ui/lib packages/*_ui/test packages/*_ui/example/lib && \
		fvm flutter analyze && \
		for pkg in packages/*_ui; do fvm dart analyze "$$pkg" || exit 1; done && \
		fvm flutter test && \
		for pkg in packages/*_ui; do fvm flutter test "$$pkg/test" || exit 1; done; \
	fi

check-rust:
	@if [ -d rust ]; then cd rust && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked; fi

check-go:
	@if [ -d go ]; then cd go && gofmt_out=$$(gofmt -l .) && test -z "$$gofmt_out" && go vet ./... && go test -race -count=1 ./...; fi

check-fastapi:
	@if [ -d fastapi ]; then cd fastapi && \
		uv run --locked ruff format --check src tests && \
		uv run --locked ruff check src tests && \
		uv run --locked mypy && \
		uv run --locked pytest -q --junitxml=/tmp/kankal-fastapi-junit.xml && \
		uv run --locked python -c "import xml.etree.ElementTree as ET, sys; root=ET.parse('/tmp/kankal-fastapi-junit.xml').getroot(); suites=[root] if root.tag=='testsuite' else list(root.findall('testsuite')); total=sum(int(s.get('tests',0)) for s in suites); skipped=sum(int(s.get('skipped',0)) for s in suites); sys.exit(0 if total>0 and skipped==0 else f'zero-skip gate failed: total={total}, skipped={skipped}')"; \
	fi

check: check-guardrails check-contracts check-web check-rust check-go check-fastapi check-flutter

verify-release:
	python3 scripts/verify-release.py $(ARGS)

dev:
	bun scripts/dev.ts

new:
	bun scripts/new-project.ts $(ARGS)
