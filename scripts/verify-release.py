#!/usr/bin/env python3
"""Diff-aware parallel MacBook release verifier (Python 3 stdlib only)."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from typing import Any

WORKSPACE_LANES: list[tuple[str, str, list[str]]] = [
    ("web", "web", ["make", "check-web"]),
    ("flutter", "flutter", ["make", "check-flutter"]),
    ("rust", "rust", ["make", "check-rust"]),
    ("go", "go", ["make", "check-go"]),
    ("fastapi", "fastapi", ["make", "check-fastapi"]),
]


def _git(repo_root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=repo_root,
        text=True,
        capture_output=True,
        check=False,
    )


def resolve_repo_root() -> Path:
    res = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        text=True,
        capture_output=True,
        check=False,
    )
    if res.returncode == 0 and res.stdout.strip():
        return Path(res.stdout.strip()).resolve()
    return Path(__file__).resolve().parent.parent


def resolve_repo_name(repo_root: Path) -> str:
    res = _git(repo_root, "rev-parse", "--git-common-dir")
    if res.returncode == 0 and res.stdout.strip():
        common = Path(res.stdout.strip())
        if not common.is_absolute():
            common = (repo_root / common).resolve()
        if common.name == ".git":
            return common.parent.name.lower()
    return repo_root.name.lower()


def resolve_sha(repo_root: Path, ref: str) -> str | None:
    res = _git(repo_root, "rev-parse", "--verify", f"{ref}^{{commit}}")
    return res.stdout.strip() if res.returncode == 0 else None


def resolve_base_sha(repo_root: Path, commit_sha: str, explicit_base: str | None) -> str | None:
    if explicit_base:
        base = resolve_sha(repo_root, explicit_base)
        if not base:
            raise SystemExit(f"error: unable to resolve --base '{explicit_base}'")
        return base
    for candidate in ("origin/main", "origin/master", "main", "master"):
        if resolve_sha(repo_root, candidate):
            mb = _git(repo_root, "merge-base", commit_sha, candidate)
            if mb.returncode == 0 and mb.stdout.strip():
                sha = mb.stdout.strip()
                if sha != commit_sha:
                    return sha
    return resolve_sha(repo_root, f"{commit_sha}~1")


def changed_files(repo_root: Path, base_sha: str | None, commit_sha: str) -> list[str]:
    if base_sha and base_sha != commit_sha:
        res = _git(repo_root, "diff", "--name-only", f"{base_sha}..{commit_sha}")
    else:
        res = _git(repo_root, "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", commit_sha)
    if res.returncode != 0:
        return []
    return [line.strip() for line in res.stdout.splitlines() if line.strip()]


def select_lanes(repo_root: Path, files: list[str], run_all: bool) -> list[tuple[str, list[str]]]:
    selected: list[tuple[str, list[str]]] = []
    if (repo_root / "scripts" / "check-guardrails.ts").is_file():
        selected.append(("guardrails", ["make", "check-guardrails"]))

    contracts_touched = any(
        f.startswith(("rust/proto/", "web/src/api/gen/")) or f == "scripts/proto-gen.ts"
        for f in files
    )
    has_contracts = (
        (repo_root / "web").is_dir()
        and (repo_root / "rust").is_dir()
        and (repo_root / "scripts" / "proto-gen.ts").is_file()
    )
    if has_contracts and (run_all or contracts_touched):
        selected.append(("contracts", ["make", "check-contracts"]))

    for lane_name, subdir, cmd in WORKSPACE_LANES:
        if not (repo_root / subdir).is_dir():
            continue
        touched = any(
            f == subdir or f.startswith(f"{subdir}/") or (lane_name == "web" and f == "Caddyfile")
            for f in files
        )
        if run_all or touched:
            selected.append((lane_name, cmd))
    return selected


def run_cmd_lane(name: str, cmd: list[str], cwd: Path) -> tuple[str, dict[str, Any], str]:
    t0 = time.monotonic()
    proc = subprocess.run(cmd, cwd=cwd, text=True, capture_output=True, check=False)
    dur = round(time.monotonic() - t0, 2)
    output = (proc.stdout or "") + (proc.stderr or "")
    status = "passed" if proc.returncode == 0 else "failed"
    return name, {"status": status, "exit_code": proc.returncode, "duration_s": dur}, output


def run_gitleaks(repo_root: Path, base_sha: str | None, commit_sha: str) -> tuple[str, dict[str, Any], str]:
    if not shutil.which("gitleaks"):
        msg = "warning: gitleaks not found in PATH; install via 'brew install gitleaks'"
        return "gitleaks", {"status": "warn_missing", "exit_code": 0, "duration_s": 0.0}, msg
    log_opts = f"{base_sha}..{commit_sha}" if (base_sha and base_sha != commit_sha) else f"-n 1 {commit_sha}"
    cmd = ["gitleaks", "git", ".", "--redact", "--exit-code", "1", "--no-banner", f"--log-opts={log_opts}"]
    cfg = repo_root / ".gitleaks.toml"
    if cfg.is_file():
        cmd.extend(["--config", str(cfg)])
    return run_cmd_lane("gitleaks", cmd, repo_root)


def write_receipt(repo_name: str, commit_sha: str, base_sha: str | None, lanes: dict[str, Any]) -> Path:
    out_dir = Path.home() / ".cache" / repo_name / "verified-commits"
    out_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(out_dir, 0o700)
    receipt_path = out_dir / f"{commit_sha}.json"
    payload = {
        "commit": commit_sha,
        "base_commit": base_sha,
        "verified_at": datetime.now(timezone.utc).isoformat(),
        "lanes": lanes,
    }
    fd = os.open(receipt_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2, sort_keys=True)
        fh.write("\n")
    os.chmod(receipt_path, 0o600)
    return receipt_path


def main() -> int:
    parser = argparse.ArgumentParser(description="Diff-aware parallel MacBook release verifier.")
    parser.add_argument("--commit", default="HEAD", help="Target commit/ref to verify (default: HEAD)")
    parser.add_argument("--base", default=None, help="Base commit/ref for diff classification")
    parser.add_argument("--all", action="store_true", help="Run all present workspace lanes regardless of diff")
    args = parser.parse_args()

    repo_root = resolve_repo_root()
    repo_name = resolve_repo_name(repo_root)
    commit_sha = resolve_sha(repo_root, args.commit)
    if not commit_sha:
        print(f"error: unable to resolve commit '{args.commit}'", file=sys.stderr)
        return 2

    base_sha = resolve_base_sha(repo_root, commit_sha, args.base)
    files = changed_files(repo_root, base_sha, commit_sha)
    lanes_to_run = select_lanes(repo_root, files, args.all)

    print(f"verify-release: repo={repo_name} commit={commit_sha[:12]} base={(base_sha or 'root')[:12]} files={len(files)}")
    results: dict[str, Any] = {}
    outputs: dict[str, str] = {}

    with ThreadPoolExecutor(max_workers=max(2, len(lanes_to_run) + 1)) as pool:
        futures = [pool.submit(run_gitleaks, repo_root, base_sha, commit_sha)]
        for lane_name, cmd in lanes_to_run:
            futures.append(pool.submit(run_cmd_lane, lane_name, cmd, repo_root))
        for fut in as_completed(futures):
            name, info, out = fut.result()
            results[name] = info
            outputs[name] = out

    failed = [name for name, info in results.items() if info["status"] == "failed"]
    for name in sorted(results):
        info = results[name]
        print(f"  [{info['status']:12s}] {name:12s} ({info['duration_s']:.2f}s)")
        if info["status"] == "warn_missing" and outputs[name]:
            print(f"    {outputs[name]}")

    if failed:
        for name in sorted(failed):
            print(f"\n--- {name} output ---\n{outputs[name].rstrip()}", file=sys.stderr)
        return 1

    receipt = write_receipt(repo_name, commit_sha, base_sha, dict(sorted(results.items())))
    print(f"receipt: {receipt} (0600)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
