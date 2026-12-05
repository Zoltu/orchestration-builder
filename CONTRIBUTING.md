# Contributing

Development setup and conventions for the Adaptive Orchestrator. For running the executor, see [`README.md`](README.md). For the full agent guidelines that govern every change, read [`AGENTS.md`](AGENTS.md).

## Development setup

```bash
bun install        # install dev dependencies (frozen lockfile)
bun run typecheck  # bun --bun tsc --noEmit
bun test           # unit tests under source/**/*.test.ts (in-memory: no disk, no network, no subprocesses)
bun run map        # symbol-level map of source/ (one line per top-level declaration)
bun run validate-data  # validate guild/ and benchmarks/ data files (reads repo data; not part of bun test)
bun run log:migrate <runId>  # migrate a legacy v1 run log to v2 (refuses active/resumable runs)
bun run log:export <runId> [--out <path>]  # write a fully materialized current-schema log.jsonl
bun run log:cat <runId> [--agent <roleId>] [--event <index>]  # print materialized log events
bun run log:verify <runId>  # verify content-addressed bodies and agent projections
```

The log commands default to `$WORKSPACE_ROOT/.orchestration/runs` (or `/workspace/.orchestration/runs`) and accept `--runs <dir>` to override.

There are no runtime dependencies — the executor and all tooling use only Bun built-ins and web-standard APIs. The dev dependencies are `@types/bun` and `typescript` only.

## Smoke benchmark

`benchmarks/hello_001/` is the smoke benchmark. It is a Foundry validation harness, not a unit test, so it is intentionally excluded from `bun test`. Exercise it manually against a hand-created output:

```bash
cd benchmarks/hello_001
printf 'hello world\n' > output.txt
bun test tests/
rm output.txt
```

## Design documents

1. [`docs/architecture.md`](docs/architecture.md) — high-level components, data flow, execution model
2. [`docs/reference.md`](docs/reference.md) — executor runtime, Guild format, HTTP API, benchmarks
3. [`docs/foundry.md`](docs/foundry.md) — meta-optimization loop (future work)
4. [`docs/security.md`](docs/security.md) — threat model and mitigations
5. [`docs/queueing.md`](docs/queueing.md) — task queueing (storage, scheduler, parking, briefing)
