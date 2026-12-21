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
- Codex CLI prompts with embedded raster sheets render text and images in source order without the CLI's `<image …>` wrappers. The hub accepts Codex JSONL records up to 16 MiB (2 MiB for other harnesses) and stores exact base64 byte ranges for indexed images. Older image rows fail closed until reindexed via `POST /api/v1/admin/reindex` with `{"prefix":"raw/<machine>/codex/"}`.
- OMP's collapsed System entry includes captured tool declarations and tool configuration as formatted JSON when `omp-system-prompt` contains `data.providerContext`. Older records without those fields cannot recover historical schemas.
- The **Skills** tab lists every current `SKILL.md` backup from `~/.omp/agent/managed-skills` and `~/.omp/agent/memories/*/skills/`, showing its source, machine, hash, escaped source text, and sibling files.
- **Statistics** shows usage counts, separate reported token counters, model shares, and linked session rankings by activity or known cost, with model filtering and a cost/context disclosure. Unpriced records are marked unknown, partial costs are subtotals, and overlapping input/cache counters are kept separate. Nightly checkpointed rollups supply rewound assistant turns, indexed tool-result source bytes, repeated complete tool calls, and tool calls per assistant turn without scanning transcript blocks on page load.

## Local development

Requires Node.js >=22.13, npm, and Chromium.

```bash
npm --prefix hub ci
npx playwright install --with-deps chromium   # Linux (omit --with-deps on Windows)
npm --prefix hub run dev:up                   # Isolated loopback hub; Ctrl+C to stop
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

### Heartbeat delivery

Current-run events commit to the local SQLite queue before heartbeat delivery. Each pass reads pages of up to 1,000 rows (bounded by 256 KiB of text, except an individually oversized row), sends up to 8 requests capped at 256 KiB of JSON each, and compacts exact matches of level, code, message, and store within windows of up to 100,000 rows before sending. The hub stores no heartbeat bodies; it updates last-seen time and collector version and logs each event as `collector.event`.

Delivery is FIFO and at least once. Acknowledged rows are deleted only after HTTP 200; failed requests and oversized rows stay queued and are reported on stderr with acknowledged and pending counts. Run `agent-collector run --heartbeat-only` to drain queued events without rescanning stores. External-asset discovery warnings are deduplicated per store, parent transcript, code, and message (up to 256 events per transcript) and cleared when a clean store walk no longer sees the transcript or when rules version or identity changes.

## Admin operations

Admin endpoints require the **current admin machine certificate** on `https://api.sessions.pedrovc.com.br`. Reader grants, non-admin certificates, and rotated-out certificates are rejected.

### Reindex sessions overlapping a date range

`POST /api/v1/admin/reindex-range` accepts required UTC `from`/`to` timestamps and returns `202` with a durable `job_id` and `status_url`. It snapshots targets matching `(ended_at >= from OR started_at >= from) AND started_at <= to` (sessions without a start date are excluded) without enqueueing them.

If any selected canonical file is an export archive or is shared by multiple sessions, the entire job fails with `422` and an aggregate `unsupported_count` without dispatching anything. The endpoint does not read or return transcript content, titles, paths, or credentials.

This Bash example needs `curl`, `jq`, GNU `date`, `API` set to the API origin, and `ADMIN_CERT`/`ADMIN_KEY` pointing to the current admin certificate and key (or the equivalent TPM-backed client invocation):

```bash
set -euo pipefail
to=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
from=$(date -u -d "$to -7 days" +%Y-%m-%dT%H:%M:%S.000Z)
accepted=$(curl --fail-with-body --silent --show-error \
  --cert "$ADMIN_CERT" --key "$ADMIN_KEY" \
  -H 'Content-Type: application/json' \
  --data "$(jq -nc --arg from "$from" --arg to "$to" '{from:$from,to:$to}')" \
  "$API/api/v1/admin/reindex-range")
status_url=$(jq -er '.status_url' <<<"$accepted")
printf 'Resume/poll this job: %s%s\n' "$API" "$status_url"
while :; do
  progress=$(curl --fail-with-body --silent --show-error \
    --cert "$ADMIN_CERT" --key "$ADMIN_KEY" "$API$status_url")
  jq '{job_id,status,counts,errors,unsupported_count}' <<<"$progress"
  case $(jq -r '.status' <<<"$progress") in
    complete) break ;;
    partial|failed) exit 1 ;;
    dispatching)
      curl --fail-with-body --silent --show-error \
        --cert "$ADMIN_CERT" --key "$ADMIN_KEY" -X POST "$API$status_url"
      printf '\n' ;;
    indexing) ;;
    *) exit 1 ;;
  esac
  sleep 5
done
```

Each `POST` to the saved status URL continues at most ten files; `GET` records observed outcomes without dispatching. Only `complete` means every target has fresh successful parsing and a ready session matching the snapshotted file and hash (an empty snapshot is also complete). `partial` means some targets succeeded and others failed; `failed` means none completed or preflight refused the job.

### Run a bounded session-rollup pass

`POST /api/v1/admin/session-rollup` enqueues one bounded rollup pass on `ROLLUP_QUEUE` and returns `202` with `job_id`, `status: "queued"`, `status_url`, and the effective `options`. Queue acceptance failures return `503` with the job ID and poll URL. Poll with `GET` on the returned `status_url`.

The request body is optional. Omit it (or pass `{}`) for scheduled defaults; otherwise override any of these integers:

| Option | Default | Allowed |
| --- | --- | --- |
| `maxPages` | 80 | 1-80 |
| `maxBlocks` | 20000 | 1-20000 |
| `pageSize` | 250 | 1-500 |
| `pagePauseMs` | 0 | 0-10000 |

Unknown keys, non-integers, and out-of-range values return `400 {"error":"invalid_options","detail":...}`; malformed JSON returns `400 {"error":"bad_json"}`. `pagePauseMs` waits before each page after the first to spread main-D1 load. Every pass stops before a page whose pause would exceed 10 minutes of wall time (well inside the 20-minute attempt lease) and logs `hub.session_rollup.time_budget` when work remains.

```bash
curl --fail-with-body --silent --show-error -X POST \
  -H 'content-type: application/json' -d '{"maxPages":20,"pagePauseMs":5000}' \
  --cert "$ADMIN_CERT" --key "$ADMIN_KEY" "$API/api/v1/admin/session-rollup"
```

Poll until `status` is `complete`, `partial`, or `failed`. `complete` means the bounded pass had no session failures, even when `result.remaining` is `pending`; submit another job to continue draining. Jobs interrupted after 20 minutes fail, and unstarted jobs expire after 24 hours.

Logs emit `hub.session_rollup.started`, `hub.session_rollup.run`, and one `hub.session_rollup.page` per page with `read_ms`, `usage_ms`, `seen_ms`, and `commit_ms` (failed pages emit `hub.session_rollup.page_failed` with the failing `stage`).

### Pricing and catalog replication

After parsing, one bounded pricing pass runs for sessions whose usage changed in that queue batch. Nightly pricing and `POST /api/v1/admin/price-usage` cover the full corpus, selecting bounded candidates through the existing version/attempt index and reporting `selectionRowsRead`.

Catalog snapshots apply atomically with version fencing on each index shard. Normal JSON batches write only changed session rows and star entries; equal-version replays skip shard writes when intact. Snapshots above the JSON payload cap use individually bound statements and still skip unchanged session rows. Outbox entries retire only after every shard accepts the captured version.

## Documentation

- [docs/agents-api.md](docs/agents-api.md): Agent API endpoints, search contract, and Python client
- [infra/cf/deploy.md](infra/cf/deploy.md): Production deployment, sharded index cutover, and preview operations
- [infra/cf/mtls.md](infra/cf/mtls.md): Cloudflare API Shield mTLS and machine enrollment
- [infra/cf/telemetry.md](infra/cf/telemetry.md): OTLP telemetry gateway and Azure Application Insights setup
- [AGENTS.md](AGENTS.md): Repository conventions, collector version bumps, and Cloudflare least-privilege rules

## Principles

- R2 is truth. The D1 catalog and search shards are derived and rebuildable from raw files.
- Never delete. Local GC or file deletion on a machine never propagates to the hub.
- Capture all, exclude explicitly. Scan the full `~/.claude` and `~/.codex` trees, plus OMP sessions and managed/memory skills, minus credentials and caches.
- Zero secrets where possible. TPM-bound keys on machines, OIDC federation to Azure, and no encryption at rest by design so search stays fast.
