# Operations

Operational procedures and runtime internals for `agent-sessions-backup`. For production deployments and sharded-index cutovers, see [infra/cf/deploy.md](../infra/cf/deploy.md).

Admin endpoints require the **current admin machine certificate** on `https://api.sessions.pedrovc.com.br`. Reader grants, non-admin certificates, and rotated-out certificates are rejected.

## Reindex sessions overlapping a date range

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

Each `POST` to the saved status URL continues at most ten files; `GET` records observed outcomes without dispatching. `dispatching` includes retryable queue failures and targets blocked by a live reservation; resume the same job after lease expiry or reservation release rather than creating a replacement. `indexing` means dispatch finished but parsing is still pending. `counts.enqueued` reflects queue acceptance, not completion, and overlaps the outcome counts. Only `complete` means every target has fresh successful parsing and a ready session matching the snapshotted file and hash (an empty snapshot is also complete). `partial` means some targets succeeded and others failed; `failed` means none completed or preflight refused the job.

## Run a bounded session-rollup pass

`POST /api/v1/admin/session-rollup` enqueues one bounded rollup pass on `ROLLUP_QUEUE` and returns `202` with `job_id`, `status: "queued"`, `status_url`, and the effective `options`. Queue acceptance failures return `503` with the job ID and poll URL. Poll with `GET` on the returned `status_url`.

The request body is optional. Omit it (or pass `{}`) for scheduled defaults; otherwise override any of these integers:

| Option | Default | Allowed |
| --- | --- | --- |
| `maxPages` | 80 | 1-80 |
| `maxBlocks` | 20000 | 1-20000 |
| `pageSize` | 250 | 1-500 |
| `pagePauseMs` | 0 | 0-10000 |

Unknown keys, non-integers, and out-of-range values return `400 {"error":"invalid_options","detail":...}`; malformed JSON returns `400 {"error":"bad_json"}`. `pagePauseMs` waits before each page after the first to spread main-D1 load. Every pass stops before a page whose pause would carry the pass past 10 minutes of wall time (well inside the 20-minute attempt lease) and logs `hub.session_rollup.time_budget` when work remains.

```bash
curl --fail-with-body --silent --show-error -X POST \
  -H 'content-type: application/json' -d '{"maxPages":20,"pagePauseMs":5000}' \
  --cert "$ADMIN_CERT" --key "$ADMIN_KEY" "$API/api/v1/admin/session-rollup"
```

Poll until `status` is `complete`, `partial`, or `failed`. `complete` means the bounded pass had no session failures, even when `result.remaining` is `pending`; submit another job to continue draining. An interrupted running attempt is marked `failed` after its 20-minute lease elapses, and unstarted jobs fail after 24 hours.

Logs emit `hub.session_rollup.started`, `hub.session_rollup.run`, and one `hub.session_rollup.page` per page with `read_ms`, `usage_ms`, `seen_ms`, and `commit_ms` (failed pages emit `hub.session_rollup.page_failed` with the failing `stage`).

## Pricing and catalog replication

After parsing, one bounded pricing pass runs for sessions whose usage changed in that queue batch. Nightly pricing and `POST /api/v1/admin/price-usage` cover the full corpus, selecting bounded candidates through the existing version/attempt index and reporting `selectionRowsRead`.

Catalog snapshots apply atomically with version fencing on each index shard. Normal JSON batches write only changed session rows and star entries; equal-version replays skip shard writes when intact. Snapshots above the JSON payload cap use individually bound statements; they still skip unchanged session rows, but replace the full star set in bounded chunks even on equal-version replay. Outbox entries retire only after every shard accepts the captured version.

## Heartbeat delivery

Current-run events commit to the local SQLite queue before heartbeat delivery. Each pass reads pages of up to 1,000 rows (bounded by 256 KiB of text, except an individually oversized row), sends up to 8 requests capped at 256 KiB of JSON each, and compacts exact matches of level, code, message, and store within windows of up to 100,000 rows before sending. The hub stores no heartbeat bodies; it updates last-seen time and collector version and logs each event as `collector.event`.

Delivery is FIFO and at least once. Acknowledged rows are deleted only after HTTP 200. Failed requests log the HTTP status and response excerpt on stderr and retain all unacknowledged events; oversized rows also stay queued. When queued rows remain at the end of a pass, stderr reports acknowledged and pending row counts. Run `agent-collector run --heartbeat-only` to drain queued events without rescanning stores. External-asset discovery warnings are deduplicated per store, parent transcript, code, and message (up to 256 events per transcript) and cleared when a clean store walk no longer sees the transcript or when rules version or identity changes.
