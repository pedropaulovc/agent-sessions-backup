---
name: alert-kql-manual-apply
description: Azure alert KQL in infra/azure/alerts/*.kql does NOT auto-deploy on merge — apply by hand (provision.sh, or az create for a NEW alert / az update for an edited one), else prod evaluates a stale query or no query at all
metadata:
  type: project
---

**Editing an `infra/azure/alerts/*.kql` file and merging does NOT update the live Azure alert.**

Same class of gap as [[deploy-migrations-gap]]: nothing in CI or Workers Builds pushes alert
changes to Azure. The Scheduled Query Alert keeps evaluating whatever KQL was last applied until
someone re-runs provisioning or updates it directly. So a merged alert fix is a no-op in prod until
you apply it.

**This gap recurs and has bitten twice.** Confirmed 2026-07-28: `collector-errors` had been
evaluating a query stale since 2026-07-18 (commit 88f187b, which nested collector-supplied fields
under `body.payload.*` so a collector couldn't forge `event`/`machine`, and updated the .kql to
match). The live alert kept reading `body.{level,code,message}` — fields that no longer existed — so
for ten days it **could not have fired on any collector error**, while the repo read as if it were
watching. A stale alert is worse than a missing one: it looks healthy. Re-run provisioning after
ANY .kql change, and treat a long gap since the last run as "assume every alert is stale."

**A NEW .kql file is worse than an unapplied edit in one respect: it does not exist in Azure at all.** Adding
`alerts/foo.kql` and merging creates nothing — the repo then *reads* as if the monitor exists while
nothing is watching. Confirmed 2026-07-28: `cert-orphan-leaked` and `cf-auth-failed` had .kql files
but no Azure alert, so nobody had run provisioning since they were added. Reconcile with:
```
diff <(az monitor scheduled-query list -g rg-agent-backup --query "[].name" -o tsv | sort) \
     <(ls infra/azure/alerts/*.kql | xargs -n1 basename | sed 's/.kql//;s/^/agent-backup-/' | sort)
```

**Apply the whole set** (idempotent; updates every alert on drift — also touches federated creds,
role assignments, action groups):
```
infra/azure/provision.sh <issuer-url>
```

**Or apply ONE alert surgically** when its timing and query range are unchanged. `--condition`
replaces the dimensions too, so a rule listed in `alert_dimensions_for()` needs them spelled out, e.g.
`"count 'Placeholder_1' > 0 where machine includes *"` for `missed-heartbeat`. Leaving them out turns
the rule back into a single alert that hides every later failure while the first one lasts:
```bash
az monitor scheduled-query update \
  --name agent-backup-<base> --resource-group rg-agent-backup \
  --condition "count 'Placeholder_1' > 0" \
  --condition-query Placeholder_1="$(cat infra/azure/alerts/<base>.kql)" \
  --skip-query-validation true
```

For `collector-errors`, apply the KQL and timing together; a query-only update would
leave its range too short for the check of a machine's last seven active hours. KQL filters
48 hours, so the rule runs hourly with a 48h window and `overrideQueryTimeRange=P2D`:

```bash
set -euo pipefail
SUBSCRIPTION_ID="$(az account show --query id -o tsv)"
RULE_NAME=agent-backup-collector-errors
QUERY="$(cat infra/azure/alerts/collector-errors.kql)"
# The query range goes first: Azure may refuse a window longer than it.
RULE_URL="https://management.azure.com/subscriptions/$SUBSCRIPTION_ID/resourceGroups/rg-agent-backup/providers/Microsoft.Insights/scheduledQueryRules/$RULE_NAME?api-version=2021-08-01"
az rest --method patch --subscription "$SUBSCRIPTION_ID" --url "$RULE_URL" \
  --body '{"properties":{"overrideQueryTimeRange":"P2D"}}'
az monitor scheduled-query update --subscription "$SUBSCRIPTION_ID" \
  --name "$RULE_NAME" --resource-group rg-agent-backup \
  --condition "count 'Placeholder_1' > 0 where machine includes * and reason includes *" \
  --condition-query Placeholder_1="$QUERY" \
  --evaluation-frequency 1h --window-size 48h --skip-query-validation true
APPLIED_QUERY="$(az monitor scheduled-query show --subscription "$SUBSCRIPTION_ID" \
  --name "$RULE_NAME" --resource-group rg-agent-backup \
  --query 'criteria.allOf[0].query' -o tsv)"
[ "$APPLIED_QUERY" = "$QUERY" ] || { echo "ERROR: deployed query differs from source" >&2; exit 1; }
APPLIED_TIMING="$(az rest --method get --subscription "$SUBSCRIPTION_ID" \
  --url "$RULE_URL" \
  --query '{frequency:properties.evaluationFrequency,window:properties.windowSize,override:properties.overrideQueryTimeRange}' -o json)"
printf '%s' "$APPLIED_TIMING" | jq -e '
  def minutes:
    capture("^P(?:(?<d>[0-9]+)D)?(?:T(?:(?<h>[0-9]+)H)?(?:(?<m>[0-9]+)M)?(?:(?<s>[0-9]+)S)?)?$")
    | ((.d // "0" | tonumber) * 1440 + (.h // "0" | tonumber) * 60
      + (.m // "0" | tonumber) + (.s // "0" | tonumber) / 60);
  [.frequency, .window, .override] | map(minutes) == [60, 2880, 2880]
'
az monitor scheduled-query show --subscription "$SUBSCRIPTION_ID" \
  --name "$RULE_NAME" --resource-group rg-agent-backup \
  --query 'criteria.allOf[0].dimensions' -o json | jq -e '
  [.[] | {name, operator, values}] | sort_by(.name)
  == [{name: "machine", operator: "Include", values: ["*"]}, {name: "reason", operator: "Include", values: ["*"]}]
'
az monitor scheduled-query show --subscription "$SUBSCRIPTION_ID" \
  --name "$RULE_NAME" --resource-group rg-agent-backup \
  --query '{frequency:evaluationFrequency,window:windowSize,override:overrideQueryTimeRange}' -o json
```
The command fails unless the deployed query matches the file, readback is 1h/48h/48h, and the
rule is split by `machine` and `reason`.

**Creating a NEW alert** needs `create`, not `update` (update fails on a nonexistent alert), and
unlike update it needs the scope/location/severity/action-group too. Take the rule's window,
frequency, severity, and dimensions from `alert_window_for()`, `alert_frequency_for()`,
`alert_severity_for()`, and `alert_dimensions_for()` in provision.sh — never hardcode them (e.g. `d1-size-forecast` is 48h/1h,
`fleet-heartbeat-silent` 2h/15m, `d1-size-critical` 1h/15m Sev1, `d1-db-full-errors` 1h/15m Sev1):
```
az monitor scheduled-query create --name agent-backup-<base> --resource-group rg-agent-backup \
  --scopes "$(az monitor log-analytics workspace show -g rg-agent-backup -n law-agent-backup --query id -o tsv)" \
  --location westus2 --condition "count 'Placeholder_1' > 0<dimensions>" \
  --condition-query Placeholder_1="$(cat infra/azure/alerts/<base>.kql)" \
  --evaluation-frequency <alert_frequency_for> --window-size <alert_window_for> \
  --severity <alert_severity_for> \
  --action-groups "$(az monitor action-group show -g rg-agent-backup -n ag-pedro-email --query id -o tsv)" \
  --skip-query-validation true
```
`<dimensions>` is empty, or ` where <column> includes *` with ` and <column> includes *` for each
further column of `alert_dimensions_for()`.
When provision.sh's query-range case lists the rule — `P2D` for `collector-errors` (see the
collector-specific procedure above), `P2D` for `d1-size-forecast` and `session-rollup-missing`,
`PT1H` for `session-rollup-errors` — reconcile `overrideQueryTimeRange` with the `az rest` patch
and readback in the rollup procedure below. A freshly created rule already queries its full
window (the range defaults to `--window-size`), so this is a no-op there; it guards an existing
rule against a pre-existing shorter override that would silently truncate the query.
Register a new rule's window in `alert_window_for()` and, when different, its frequency in
`alert_frequency_for()`, severity in `alert_severity_for()` and dimensions in
`alert_dimensions_for()` in provision.sh; provisioning
reconciles query, timing, severity, dimension, and query-range drift.

`<base>` = the .kql basename (e.g. `parse-errors` → alert `agent-backup-parse-errors`). The shared
`count 'Placeholder_1' > 0` condition is generic across all alerts, so any summarize/threshold logic
must live INSIDE the .kql (emit a row only when it should fire). `--skip-query-validation` because the
workspace may lack the OTelLogs table on a fresh provision.

**Confirm drift / verify after apply:** compare the deployed query to the file —
`az monitor scheduled-query show --name agent-backup-<base> --resource-group rg-agent-backup --query "criteria.allOf[0].query" -o tsv`
(command substitution strips trailing newlines on both sides, so trailing whitespace won't cause a
spurious mismatch).

**Diagnosing what an alert actually fired on:** `az` is authed to the alerting sub. Query the raw
event bodies in Log Analytics workspace `law-agent-backup`
(customerId 8ea9a5fa-d706-4c12-b952-5b7ba9631221), e.g. for parse errors:
`OTelLogs | extend body=todynamic(Body) | where body.event=='parse.error' | project TimeGenerated, body.file_id, body.error`.

## Session-rollup alerts and workbook: surgical deployment

The rollup contract is `hub.session_rollup.run`, with `run_id`, `trigger` (`scheduled`
or `manual`), and `outcome` (`complete`, `partial`, or `failed`). `partial` means
session failures, not unfinished backfill. Returned passes include `examined`,
`pages`, `completed`, `superseded`, `failed`, `pending`, `remaining`, and `ms`; thrown
passes include `error` and `ms`, without invented counters. A page failure also
emits `hub.session_rollup.page_failed`. Manual job claim or terminal persistence
failures emit `hub.session_rollup.delivery_failed`, with `run_id`, `trigger`, and
`error`. Both alert queries restrict `ServiceName` to `sessions-hub` so preview
services cannot satisfy production liveness.

- `session-rollup-errors`: any partial/failed summary, page failure, or manual job
  delivery/persistence failure in the last hour. A subsequent complete pass does
  not erase an earlier error.
- `session-rollup-missing`: no complete/partial summary from either scheduled or
  manual execution in the last 26h. Failed/started/page-failure/delivery-failure
  events alone do not satisfy it. Empty or missing `OTelLogs` still produces the absence row.
- Pending work is expected for a bounded pass and never triggers either rule by
  itself. A manual bootstrap counts as liveness, but does not prove cron delivery.

Apply only after the reviewed worker deployment and first manual complete/partial
summary is visible in Azure; otherwise the missing rule correctly fires during
bootstrap. Deploying worker code or merging this file does not apply Azure changes.
These commands change only one rule at a time and use the existing email action
group, not the full provisioning script.

Run from the repository root in an authenticated Azure shell:

```bash
set -euo pipefail
SUBSCRIPTION_ID="$(az account show --subscription 'Pay-As-You-Go Dev/Test' --query id -o tsv)"
RG_NAME=rg-agent-backup
LAW_ID="$(az monitor log-analytics workspace show --subscription "$SUBSCRIPTION_ID" -g "$RG_NAME" -n law-agent-backup --query id -o tsv)"
AG_ID="$(az monitor action-group show --subscription "$SUBSCRIPTION_ID" -g "$RG_NAME" -n ag-pedro-email --query id -o tsv)"

# Run this block once per rule. After the first manual summary has arrived,
# repeat with BASE=session-rollup-missing.
BASE=session-rollup-errors
case "$BASE" in
  session-rollup-errors) WINDOW=1h; FREQUENCY=15m; QUERY_RANGE=PT1H ;;
  session-rollup-missing) WINDOW=48h; FREQUENCY=1h; QUERY_RANGE=P2D ;;
  *) echo "Unexpected rollup rule: $BASE" >&2; exit 1 ;;
esac
RULE_NAME="agent-backup-$BASE"
QUERY="$(cat "infra/azure/alerts/$BASE.kql")"
# A failed list must abort, not be mistaken for a nonexistent rule.
EXISTING="$(az monitor scheduled-query list --subscription "$SUBSCRIPTION_ID" -g "$RG_NAME" --query "[?name=='$RULE_NAME'].name" -o tsv)"
if [ -z "$EXISTING" ]; then
  az monitor scheduled-query create --subscription "$SUBSCRIPTION_ID" \
    --name "$RULE_NAME" --resource-group "$RG_NAME" \
    --scopes "$LAW_ID" --location westus2 \
    --condition "count 'Placeholder_1' > 0" --condition-query Placeholder_1="$QUERY" \
    --description "agent-sessions-backup: $BASE (see infra/azure/alerts/$BASE.kql)" \
    --evaluation-frequency "$FREQUENCY" --window-size "$WINDOW" --severity 2 \
    --action-groups "$AG_ID" --skip-query-validation true --only-show-errors
else
  az monitor scheduled-query update --subscription "$SUBSCRIPTION_ID" \
    --name "$RULE_NAME" --resource-group "$RG_NAME" \
    --condition "count 'Placeholder_1' > 0" --condition-query Placeholder_1="$QUERY" \
    --evaluation-frequency "$FREQUENCY" --window-size "$WINDOW" --severity 2 \
    --action-groups "$AG_ID" --skip-query-validation true --only-show-errors
fi
# Reconcile query-range drift independently: CLI updates preserve old overrides.
RULE_URL="https://management.azure.com/subscriptions/$SUBSCRIPTION_ID/resourceGroups/$RG_NAME/providers/Microsoft.Insights/scheduledQueryRules/$RULE_NAME?api-version=2021-08-01"
ISO_DURATION_MINUTES='
  def minutes:
    capture("^P(?:(?<d>[0-9]+)D)?(?:T(?:(?<h>[0-9]+)H)?(?:(?<m>[0-9]+)M)?(?:(?<s>[0-9]+)S)?)?$")
    | ((.d // "0" | tonumber) * 1440 + (.h // "0" | tonumber) * 60
      + (.m // "0" | tonumber) + (.s // "0" | tonumber) / 60);
'
EXPECTED_RANGE_MINUTES="$(jq -nr --arg duration "$QUERY_RANGE" "$ISO_DURATION_MINUTES \$duration | minutes")"
CURRENT_RANGE="$(az rest --method get --subscription "$SUBSCRIPTION_ID" --url "$RULE_URL" --query properties.overrideQueryTimeRange -o json)"
CURRENT_RANGE_MINUTES="$(printf '%s' "$CURRENT_RANGE" | jq -r "$ISO_DURATION_MINUTES if . == null then -1 else minutes end")"
if [ "$CURRENT_RANGE_MINUTES" != "$EXPECTED_RANGE_MINUTES" ]; then
  RANGE_PATCH="$(jq -n --arg duration "$QUERY_RANGE" '{properties: {overrideQueryTimeRange: $duration}}')"
  az rest --method patch --subscription "$SUBSCRIPTION_ID" --url "$RULE_URL" \
    --body "$RANGE_PATCH" --only-show-errors
fi
APPLIED_RANGE="$(az rest --method get --subscription "$SUBSCRIPTION_ID" --url "$RULE_URL" --query properties.overrideQueryTimeRange -o json)"
APPLIED_RANGE_MINUTES="$(printf '%s' "$APPLIED_RANGE" | jq -r "$ISO_DURATION_MINUTES if . == null then -1 else minutes end")"
if [ "$APPLIED_RANGE_MINUTES" != "$EXPECTED_RANGE_MINUTES" ]; then
  echo "ERROR: $RULE_NAME query-range readback mismatch: expected $QUERY_RANGE, got $APPLIED_RANGE" >&2
  exit 1
fi
az monitor scheduled-query show --subscription "$SUBSCRIPTION_ID" \
  --name "$RULE_NAME" --resource-group "$RG_NAME" \
  --query '{enabled:enabled,frequency:evaluationFrequency,window:windowSize,override:overrideQueryTimeRange,criteria:criteria,actions:actions}' -o json
```

The `collector-errors` KQL reads 48 hours and evaluates hourly. It fires when a failure,
grouped by machine/store/reason/stable target, is in each of the machine's last seven
active hours: UTC hour bins in which its heartbeats reached the hub. Hours asleep don't
count either way, so a night of sleep neither resolves nor restarts the alert. Collector
events have no source timestamp or explicit recovery event, so `TimeGenerated` is receipt
time, and a buffered backlog lands in one hour bin. The alert resolves once an active hour
passes without the failure. Provisioning reconciles the 1h frequency, 48h window, `P2D` query-range
override, and the `machine` and `reason` dimensions.

The missing rule uses the supported 48h scan window with hourly evaluation; KQL
itself applies the exact 26h horizon. Do not change the frequency to 26h or shrink
its window to 1h. Provisioning and the surgical commands explicitly reconcile
`overrideQueryTimeRange` to `P2D` for missing completion and collector
errors, and `PT1H` for rollup errors (provisioning also reconciles `P2D` for
`d1-size-forecast`), then fail on a readback mismatch (equivalent
ISO duration spellings are accepted). This prevents a preexisting short override
from silently truncating these queries.
The current [scheduled-query CLI](https://learn.microsoft.com/en-us/cli/azure/monitor/scheduled-query)
does not expose a dedicated override flag, so the commands use the supported
[REST PATCH property](https://learn.microsoft.com/en-us/rest/api/monitor/scheduled-query-rules/update?view=rest-monitor-2021-08-01).
Azure documents the
[two-day query maximum](https://learn.microsoft.com/en-us/azure/azure-monitor/alerts/alerts-create-log-alert-rule#configure-alert-rule-conditions)
separately from evaluation frequency.

Using the same `SUBSCRIPTION_ID`, `RG_NAME`, and `LAW_ID`, update only the existing
workbook (stable resource ID, no new panel):

```bash
WORKBOOK_NAME=03c0208e-6d39-4a92-8502-b0c4a983d7e1
WORKBOOK_BODY_FILE="$(mktemp)"
trap 'rm -f "$WORKBOOK_BODY_FILE"' EXIT
jq -n --arg location westus2 \
  --arg displayName 'Agent sessions backup - System health' \
  --arg sourceId "$LAW_ID" --arg hiddenLink "hidden-link:$LAW_ID" \
  --slurpfile workbook infra/azure/workbooks/system-health.workbook.json \
  '{
    location: $location, kind: "shared", tags: {($hiddenLink): "Resource"},
    properties: {
      displayName: $displayName,
      serializedData: ($workbook[0] | .fallbackResourceIds = [$sourceId] | tojson),
      version: "Notebook/1.0", sourceId: $sourceId, category: "workbook"
    }
  }' > "$WORKBOOK_BODY_FILE"
az rest --method put --subscription "$SUBSCRIPTION_ID" \
  --url "https://management.azure.com/subscriptions/$SUBSCRIPTION_ID/resourceGroups/$RG_NAME/providers/Microsoft.Insights/workbooks/$WORKBOOK_NAME?api-version=2023-06-01" \
  --body "@$WORKBOOK_BODY_FILE" --only-show-errors
rm -f "$WORKBOOK_BODY_FILE"
trap - EXIT
```

The existing recent-errors table explicitly selects partial/failed rollup summaries
even if their log severity is informational. It displays service, outcome, run ID,
error message, returned-pass counters and duration, retaining raw details.

### Synthetic KQL controls

These synthetic scenarios are to execute, not claims of already-executed validation.
For the collector-errors query, replace its `let asof = ...;` and `let otel = union ...;`
declarations with the first fixture below; it should emit exactly one row for each machine whose name
starts with `fires_`.
For the fleet-heartbeat-silent query, replace its `let logs = ...;` and `let spans = ...;`
declarations with the second fixture and set `scenario` to each table value.
For the d1-size query, replace the same declaration with the d1-size fixture; it should emit
exactly the five rows listed there.
For the session-rollup queries, replace the same declaration with the session-rollup fixture
and set `scenario` to each table value. The rollup errors query should emit one row
for partial, failed, page_failed, and delivery_failed; the missing query should emit
one row for failed, page_failed, delivery_failed, missing, stale, foreign, and
unknown_trigger. Complete, pending, and partial all satisfy liveness; a complete
summary with an unknown trigger does not.

#### Collector-errors persistence control

Each pattern is one machine, one character per hour, ending in the current hour. `E` is an
active hour with the failure, `N` the same failure under a new random file name, `O` an
oversized file, `F` a different file, `.` an active hour without a failure, `1` an hour with
a single heartbeat and no failure, `B` seven failures in one hour, `C` a failure without a
store or a ": " in its message, `P` an unreadable file whose name holds the size-limit phrase,
and `z` an hour asleep. `fires_oversized` should have the reason `file_too_large`,
`fires_without_store` `check_failed` with the message of hour 0, `fires_phrase_in_name`
`read_failed`, and the other rows `upload_failed`. `quiet_other_service` comes from another Worker.

```kusto
let asof = bin(now(), 1h) + 58m;
let otel = datatable(machine:string, pattern:string)
[
  "fires_persistent", "EEEEEEE",
  "fires_across_sleep", "EEEEzzzzzzzzEEE",
  "fires_while_asleep", "EEEEEEEzzzzzzzz",
  "fires_across_waking_hour", "EEEEEE1zzzzE",
  "fires_new_random_names", "NNNNNNN",
  "fires_oversized", "OOOOOOO",
  "fires_without_store", "CCCCCCC",
  "fires_phrase_in_name", "PPPPPPP",
  "quiet_six_hours", "EEEEEE",
  "quiet_fixed", "EEEEEEEE..",
  "quiet_clean_hour", "EEE.EEEE",
  "quiet_changed_target", "EEEEEEF",
  "quiet_burst", "zzzzzzB",
  "quiet_other_service", "EEEEEEE"
]
| extend hoursAgo = range(0, strlen(pattern) - 1)
| mv-expand hoursAgo to typeof(int)
| extend state = substring(pattern, strlen(pattern) - 1 - hoursAgo, 1), hour = bin(asof, 1h) - hoursAgo * 1h
| where state != "z"
| extend part = range(0, 13)
| mv-expand part to typeof(int)
| extend heartbeat = part < 7
| where iff(heartbeat, part < iff(state == "1", 1, 4), state !in (".", "1") and part < iff(state == "B", 14, 8))
| extend file = case(state == "N", strcat("temp-", substring(hash_md5(tostring(hour)), 0, 16), ".guard"), state == "F", "other.jsonl", state == "P", "finalize limit.jsonl", "file.jsonl")
| extend message = iff(state == "C", strcat("check failed in hour ", hoursAgo), strcat(file, iff(state == "O", ": multipart failed: file of 6000000000 bytes exceeds the 5368709120-byte R2 single-put finalize limit; not uploaded", ": read failed")))
| extend code = case(state == "C", "check_failed", state == "P", "read_failed", "upload_failed")
| extend payload = bag_merge(bag_pack("level", "error", "code", code, "message", message), iff(state == "C", dynamic({}), bag_pack("store", "codex")))
| project TimeGenerated = hour + iff(heartbeat, part * 5m, part * 1ms),
    ServiceName = iff(machine == "quiet_other_service", "sessions-hub-preview", "sessions-hub"), Body = tostring(iff(heartbeat,
    bag_pack("event", "hub.heartbeat", "machine", machine),
    bag_pack("event", "collector.event", "machine", machine, "payload", payload)));
```

#### Fleet-heartbeat-silent control

Each scenario is one 2h window with an event of each kind every 15 minutes, except that
`request_gap` spaces the requests. `d1_full` has the
shape of the 2026-11-12 outage and should give `hub_rejects_heartbeats`, as should `forbidden`
and `long_failing_runs`, whose runs retry uploads and have not reached their heartbeat.
`blocked_at_edge` should give `no_heartbeats_for_24h`, as should `late_logs`, whose newest logs
are 40 minutes old, and `d1_full_all_day` should give both. The others should give no row: `asleep`
is a night, `one_run_retried` is a single collector run right after it that got four 500s in
12 seconds, `partly_failing` still accepts heartbeats, `waking` has good spans whose log lines
have not landed yet, `public_probes` are strangers on the viewer host, and `pipeline_silent`
belongs to missed-heartbeat.

```kusto
let scenario = "d1_full";
let shape = datatable(name:string, youngest_age_s:long, requests:int, path:string, status:string, request_gap:timespan, heartbeats:int, beacons:int)
[
  "d1_full", 7200, 7, "/api/v1/heartbeat", "500", 15m, 0, 7,
  "forbidden", 7200, 7, "/api/v1/heartbeat", "403", 15m, 0, 7,
  "blocked_at_edge", 90000, 0, "/api/v1/heartbeat", "", 15m, 0, 7,
  "asleep", 43920, 0, "/api/v1/heartbeat", "", 15m, 0, 7,
  "one_run_retried", 28800, 4, "/api/v1/heartbeat", "500", 4s, 0, 7,
  "long_failing_runs", 7200, 7, "/api/v1/files/content", "500", 15m, 0, 7,
  "partly_failing", 700, 5, "/api/v1/heartbeat", "500", 15m, 2, 7,
  "waking", 28800, 3, "/api/v1/heartbeat", "200", 15m, 0, 7,
  "pipeline_silent", 90000, 7, "/api/v1/heartbeat", "500", 15m, 0, 0,
  "d1_full_all_day", 90000, 7, "/api/v1/heartbeat", "500", 15m, 0, 7,
  "late_logs", 90000, 0, "/api/v1/heartbeat", "", 15m, 0, 7,
  "public_probes", 7200, 7, "/api/v1/heartbeat", "401", 15m, 0, 7
]
| where name == scenario
| extend i = range(1, 7)
| mv-expand i to typeof(int)
| extend TimeGenerated = now() - i * 15m + 1m, ServiceName = "sessions-hub";
let logs = shape
| extend Body = pack_array(
    iff(i <= beacons, '{"event":"hub.watchdog.run","machine_count":4,"roster_ok":true}', ""),
    iff(i <= beacons, strcat('{"event":"hub.machine.heartbeat_age","machine":"a","age_seconds":', youngest_age_s, "}"), ""),
    iff(i <= beacons, '{"event":"hub.machine.heartbeat_age","machine":"retired","age_seconds":9101255}', ""),
    iff(i <= heartbeats, '{"event":"hub.heartbeat","machine":"a"}', ""))
| mv-expand Body to typeof(string)
| where isnotempty(Body) and not(name == "late_logs" and i < 3);
let spans = shape
| where i <= requests
| extend TimeGenerated = now() - i * request_gap, Kind = "Server", ResultCode = status,
    Attributes = bag_pack("url.path", path, "http.request.method", iff(path has "files", "PUT", "POST"),
        "server.address", iff(name == "public_probes", "sessions.pedrovc.com.br", "api.sessions.pedrovc.com.br"));
```

#### D1-size failed-probe control

A failed probe (`bytes=-1`) should alert only when a database's two newest gauges both
failed. The source query should emit exactly `two_failed`, `over_limit_two_failed` and
`null_between` with `bytes=-1`, and `over_limit` and `over_limit_one_failed` with
8589934592 (8 GiB, the last good size). `one_failed` is the 2026-12-23 false alarm. `lone_a` and `lone_b` sort next to
each other with one failed gauge each, so a pair must not form across databases.
`redelivered` is one failed gauge delivered twice by the gateway, `null_between` has an
unreadable gauge between two failures, and `foreign_service` comes from another Worker.

```kusto
let otel = datatable(age:timespan, database:string, bytes:long)
[
  46m, "healthy", 2699288576, 31m, "healthy", 2699288576, 16m, "healthy", 2699288576, 1m, "healthy", 2699288576,
  46m, "one_failed", 2699288576, 31m, "one_failed", 2699288576, 16m, "one_failed", 2699288576, 1m, "one_failed", -1,
  46m, "recovered", 2699288576, 31m, "recovered", -1, 16m, "recovered", -1, 1m, "recovered", 2699288576,
  46m, "alternating", 2699288576, 31m, "alternating", -1, 16m, "alternating", 2699288576, 1m, "alternating", -1,
  46m, "two_failed", 2699288576, 31m, "two_failed", 2699288576, 16m, "two_failed", -1, 1m, "two_failed", -1,
  1m, "lone_a", -1,
  1m, "lone_b", -1,
  70m, "older_outside_window", -1, 1m, "older_outside_window", -1,
  16m, "over_limit", 8589934592, 1m, "over_limit", 8589934592,
  16m, "over_limit_one_failed", 8589934592, 1m, "over_limit_one_failed", -1,
  31m, "over_limit_two_failed", 8589934592, 16m, "over_limit_two_failed", -1, 1m, "over_limit_two_failed", -1,
  16m, "redelivered", 2699288576, 1m, "redelivered", -1, 1m, "redelivered", -1,
  31m, "null_between", -1, 16m, "null_between", long(null), 1m, "null_between", -1,
  16m, "foreign_service", -1, 1m, "foreign_service", -1
]
| project TimeGenerated = now() - age,
    ServiceName = iff(database == "foreign_service", "sessions-hub-preview", "sessions-hub"),
    Body = tostring(bag_pack("event", "hub.d1.db_size_bytes", "database", database, "bytes", bytes));
```

#### Session-rollup controls

For the session-rollup queries, replace the source query's `let otel = union ...;`
declaration with the fixture below.
```kusto
let scenario = 'partial';
let otel = datatable(Case:string, Event:string, Outcome:string, Trigger:string, ServiceName:string)
[
  'complete', 'hub.session_rollup.run', 'complete', 'scheduled', 'sessions-hub',
  'pending', 'hub.session_rollup.run', 'complete', 'manual', 'sessions-hub',
  'partial', 'hub.session_rollup.run', 'partial', 'manual', 'sessions-hub',
  'failed', 'hub.session_rollup.run', 'failed', 'scheduled', 'sessions-hub',
  'page_failed', 'hub.session_rollup.page_failed', '', 'manual', 'sessions-hub',
  'delivery_failed', 'hub.session_rollup.delivery_failed', '', 'manual', 'sessions-hub',
  'stale', 'hub.session_rollup.run', 'complete', 'scheduled', 'sessions-hub',
  'unknown_trigger', 'hub.session_rollup.run', 'complete', 'unknown', 'sessions-hub',
  'foreign', 'hub.session_rollup.run', 'complete', 'manual', 'sessions-hub-preview'
]
| where Case == scenario
| project TimeGenerated=iff(Case == 'stale', ago(27h), ago(5m)), ServiceName,
    Body=tostring(bag_pack('event', Event, 'outcome', Outcome, 'trigger', Trigger,
        'run_id', 'synthetic-rollup', 'failed', iff(Case == 'partial', 1, 0),
        'pending', 100, 'remaining', 'pending', 'ms', 42,
        'error', iff(Case in ('failed', 'page_failed', 'delivery_failed'), 'Synthetic rollup failure', '')));
```

For a missing-table control, retain the original fuzzy union and change only
`OTelLogs` to a verified nonexistent table name. The errors rule must remain empty
and the missing rule must still emit one row. Repeat with a complete summary 25h
old (no missing row) and 27h old (one missing row), and with only failed summaries
plus an old completion. Test a mixed recent failed+complete input too: errors
must still emit the failure while liveness remains satisfied.
