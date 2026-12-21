# agent-sessions-backup

Back up, index, search, and view AI agent and chat sessions across machines and harnesses from one Cloudflare deployment.

It covers Claude Code, Codex CLI, OMP (Oh My Pi), Antigravity (`agy`), OMP managed and memory skills, ChatGPT web, and Claude web.

## How it works

A Python collector (`agent-collector`, installed with `uv`) runs on each machine and uploads new or changed files incrementally over mTLS with TPM-bound client certificates. It also sends bounded heartbeats with event counts and its reported version.

The hub runs on Cloudflare Workers:

- R2 stores the raw uploaded files and is the source of truth.
- D1 holds the authoritative catalog (`DB`) and session-hash-sharded SQLite FTS5 indexes (`IDX00` to `IDX15` in production, two shards in preview).
- Queues decouple file parsing and session rollups from request handling.
- The viewer renders chat-style transcripts with faceted full-text search, passkey login, an Activity trace panel, a Skills tab, and a Statistics page.
- Observability exports Cloudflare Workers logs over an OTLP gateway to Azure Application Insights using Entra workload identity federation and no stored Azure secrets.

### Endpoints and auth

Passkey approval, single-use PKCE grant exchange, and read-grant bearer APIs share `https://sessions.pedrovc.com.br`. Cached grants bind reads to that viewer origin (`viewerUrl`); old originless caches must re-authenticate, and conflicting explicit read endpoints are rejected.

Collectors, certificate operations, and machine, fleet, and admin APIs run on `https://api.sessions.pedrovc.com.br` under mTLS. See [docs/agents-api.md](docs/agents-api.md#base-url--auth) for the full contract and `agent-sessions` CLI usage.

### Search and viewer behavior

Search preserves matching transcript blocks and text across shards, using shard-local BM25 ranking. Duration, token, and cost priorities, global facet counts, media URLs, and offset pagination work across the sharded layout. Search returns `503` while catalog reconciliation has a backlog rather than serving stale filters or costs. Offset pages are not snapshots under concurrent writes; see [docs/agents-api.md](docs/agents-api.md#get-apiv1search).

Full-text search also indexes stored session titles and the displayed first-interaction title, including OMP titles that never appear in transcript messages. Title matches are labeled and link to the session; block matches keep their deep links. Facets count each session once even if it matches both title and transcript.

In the viewer:

- Transcripts stay visible by default. Expand **Activity trace** for the current page's model and tool activity, event and error filters, and links back to turns. Duration shows recorded OMP timing spans or timestamp markers; Sequence includes events without timestamps. Per-tool totals include only recorded durations and may overlap.
- Codex CLI prompts with embedded raster sheets render text and images in source order without the CLI's `<image …>` wrappers. The hub accepts Codex JSONL records up to 16 MiB (2 MiB for other harnesses) and stores exact base64 byte ranges for indexed images. Older image rows fail closed until reindexed via `POST /api/v1/admin/reindex` with `{"prefix":"raw/<machine>/codex/"}`; repeat until `200` / `done: true` (enqueueing finished) and wait for `index_state: "ready"`.
- OMP's collapsed System entry includes captured tool declarations and tool configuration as formatted JSON when `omp-system-prompt` contains `data.providerContext`. Older records without those fields cannot recover historical schemas.
- The **Skills** tab lists every current `SKILL.md` backup from `~/.omp/agent/managed-skills` and `~/.omp/agent/memories/*/skills/`, showing its source, machine, hash, escaped source text, and sibling files.
- **Statistics** shows usage counts, separate reported token counters, model shares, and linked session rankings by activity or known cost, with model filtering and a cost/context disclosure. Unpriced records are marked unknown, partial costs are subtotals, and overlapping input/cache counters are kept separate. Nightly checkpointed rollups supply rewound assistant turns, indexed tool-result source bytes, repeated complete tool calls, and tool calls per assistant turn without scanning transcript blocks on page load.

## Local development

Requires Node.js >=22.13, npm, and Chromium.

```bash
npm --prefix hub ci
npx --prefix hub playwright install --with-deps chromium   # Linux (omit --with-deps on Windows)
npm --prefix hub run dev:up                                # Isolated loopback hub; Ctrl+C to stop
```

Local development needs no Wrangler scopes and no Cloudflare login. Use `npm --prefix hub run dev:reset` only after stopping `dev:up`.

Run checks before review:

```bash
npm --prefix hub test
npm --prefix hub run typecheck
npm --prefix hub run test:e2e
```

To open a PR's isolated preview environment:

```bash
npm --prefix hub run preview:open -- --pr <number>
```

Local `npm run deploy` intentionally refuses production deployment; protected `main` CI is the only production control plane. See [infra/cf/deploy.md](infra/cf/deploy.md) for deployment and preview details.

## Layout

| Path | Contents |
| --- | --- |
| `hub/` | Cloudflare Workers: sessions hub (API, viewer, ingest), OIDC issuer, telemetry gateway |
| `collector/` | Per-machine Python collector (`agent-collector` CLI) |
| `client/` | Python reader client (`agent-sessions` CLI) |
| `infra/` | Azure provisioning (`az` CLI), Cloudflare mTLS/cert setup, deployment and preview control scripts |
| `scripts/` | Enrollment/update wrappers, local corpus seeding, price sync, and verification scripts |
| `docs/` | Agent API contract (`agents-api.md`) and design notes |
| `memory/` | Project memory notes for AI agents working in this repository |

## Collector setup and updates

### Enroll a new Windows collector

Run in native Windows PowerShell as the user who will run the collector (not WSL or Git Bash). Install [uv](https://docs.astral.sh/uv/getting-started/installation/) and Git, clone the repository so `infra/cf/enroll-cert.py` and `collector/` are both present, and create the short-lived Cloudflare enrollment token described in [infra/cf/mtls.md](infra/cf/mtls.md#mint-the-enrollment-token-dashboard-1-min).

```powershell
git clone https://github.com/pedropaulovc/agent-sessions-backup.git
Set-Location agent-sessions-backup
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force
$env:CLOUDFLARE_API_TOKEN = '<short-lived enrollment token>'
try {
    .\scripts\enroll-windows-collector.ps1
} finally {
    Remove-Item Env:CLOUDFLARE_API_TOKEN
}
```

The wrapper delegates to `uv run <checkout>/infra/cf/enroll-cert.py`: it installs a compatible collector if needed, imports the certificate, verifies authenticated hub access, sends a heartbeat, and installs the 15-minute scheduled task. Pass `-NoSchedule` to run one full pass instead. Run `Get-Help .\scripts\enroll-windows-collector.ps1 -Full` for `-MachineId`, `-Out`, `-Admin`, and `-InstallStaged`.

For recovery with a certificate already staged and registered by a hub administrator, omit the Cloudflare token:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force
Remove-Item Env:CLOUDFLARE_API_TOKEN -ErrorAction SilentlyContinue
.\scripts\enroll-windows-collector.ps1 -InstallStaged -MachineId workstation-windows -Out 'C:\cert material'
```

### Update a Windows collector

Updates an enrolled collector to `main`, replaces its scheduled task, and sends a heartbeat after waiting for any in-progress scheduled run to finish:

```powershell
iwr https://raw.githubusercontent.com/pedropaulovc/agent-sessions-backup/main/scripts/update-windows-collector.ps1 | iex
```

### Update a Linux or WSL collector

Updates an enrolled collector to `main`, replaces its systemd user timer, and sends a heartbeat. Requires `uv` and a working `systemctl --user` session (WSL must have systemd enabled):

```bash
curl -fsSL https://raw.githubusercontent.com/pedropaulovc/agent-sessions-backup/main/scripts/setup-linux-collector.sh | bash -s -- --interval 15
```

See [docs/operations.md](docs/operations.md#heartbeat-delivery) for collector heartbeat queuing and delivery details.

## Documentation

- [docs/operations.md](docs/operations.md): Admin reindex and rollup jobs, pricing, catalog replication, and heartbeat delivery
- [docs/agents-api.md](docs/agents-api.md): Agent API endpoints, search contract, and Python client
- [infra/cf/deploy.md](infra/cf/deploy.md): Production deployment, sharded index cutover, and preview operations
- [infra/cf/mtls.md](infra/cf/mtls.md): Cloudflare API Shield mTLS and machine enrollment
- [infra/cf/telemetry.md](infra/cf/telemetry.md): OTLP telemetry gateway and Azure Application Insights setup
- [AGENTS.md](AGENTS.md): Repository conventions, collector version bumps, and Cloudflare least-privilege rules

## Principles

- R2 is truth. The D1 catalog and search shards are derived and rebuildable from raw files.
- Never delete. Local GC or file deletion on a machine never propagates to the hub.
- Capture all, exclude explicitly. Scan the full `~/.claude` and `~/.codex` trees, Antigravity (`agy`) sessions, and OMP sessions and managed/memory skills, minus credentials and caches.
- Zero secrets where possible. TPM-bound keys on machines, OIDC federation to Azure, and no encryption at rest by design so search stays fast.
