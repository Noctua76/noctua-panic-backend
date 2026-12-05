# Guard Operational Intelligence — acceptance candidate

## Boundary

Development only. No merge, production migration, deployment or provider dispatch is authorized by this package. The Guard PWA, provider delivery, incident status transitions and all patrol timings are unchanged. Dashboard stays v2.0.0.

## Sources and rules

| Dimension / reason | Authoritative source | Evaluation / recovery |
|---|---|---|
| Duty | Existing `/guards/active` standard-session eligibility | Existing logout and shift-end + 15 minute rule; duty count remains independent of severity |
| PANIC_OPEN / Critical | Persisted `incidents.guard_ref`, company/site and optional `guard_session_id` | Active and In Progress remain Critical; confirmed Resolved ends the cause; no Site-only inference and logout never clears it |
| PATROL_OVERDUE / Attention | Recurring schedule anchor, manual occurrence, persisted Random occurrence and exactly one matching standard scheduled-session owner | Existing scheduled-at boundary; completed patrol or existing corrected outcome ends cause |
| PATROL_MISSED / Attention | Same ownership and existing lifecycle missed boundary | Earlier of scheduled + 120 minutes and shift end; completion/corrected outcome or explicit schedule deactivation closes cause |
| PATROL_COMPLETED_LATE | Actual completed_late patrol log with explicit guard/session | If no prior observed cause: observation-only completed episode; never claim an earlier inferred live state |
| HEARTBEAT_LOSS | Existing heartbeat is only freshness telemetry | DISABLED: no accepted prolonged-loss SLA accounting for background/locked screen |
| GPS_STALE | Existing location timestamps | DISABLED: no accepted background/locked-screen GPS absence failure threshold |

Operational severity is maximum of all active causes, separate from duty. No manual resolution endpoint is added. Acknowledge and notes record awareness/actions only. Random days whose persisted timezone differs from the session wall-clock zone are excluded: this schema cannot prove their original session-zone ownership. Ambiguous scheduled-session ownership is excluded, counted only within the authorized tenant and documented rather than guessed. An actual patrol completion satisfies the existing Site occurrence even if the scanning guard differs from the unique scheduled owner.

## Persistence and independence

The additive migration creates runtime health, append-only per-cause history/actions, patrol observation identities and a transactional source outbox in the existing PostgreSQL database. Source triggers append only the necessary identity/status/timing fields; they do not query or lock the ledger and do not call providers. Events are atomic with the existing source transaction. No personal incident content, questionnaire answers, credentials or notes are copied into the outbox.

A Backend-owned monitor starts at application startup and every 60 seconds. A database advisory leader lock prevents duplicate workers across instances. Each outbox event is processed transactionally with its receipt marker; receipt replay, occurrence keys and per-guard locks prevent duplicate active episodes. Short Active→Resolved events during monitor downtime are retained. Completed receipts remain available; no destructive retention policy is introduced.

The ledger is per cause. The aggregate severity at any point is reconstructible from these cause intervals; action records also persist the No Duty transition when a session completes. Starts/ends describe actual observation, not an invented pre-activation timeline. Source timestamps are stored separately. Existing open incidents/sessions may be observed at activation; pre-activation patrol slots are not backfilled. There is up to one monitor interval of normal observation delay. UTC instants are stored; Dashboard formats browser-local time and names its timezone.

Pool acquisition is bounded at 5 seconds, statements at 5 seconds, mutation locks at 2 seconds and monitor work has a 50-second cooperative budget (an already running statement can consume its remaining 5 seconds). Pending receipt batches are limited to 1000 per pass. Backlog, failures and a missed pair of monitor cycles result in unverified/stale assessment, never a healthy assertion. Technical freshness threshold 125 seconds = two monitor cycles plus one query deadline; it is not a guard connectivity rule.

## Contracts and permissions

- Existing `GET /guards/active` preserves `guards` and adds `operational`. No new polling interval/request stream. GET handlers use read-only transactions; they never reconcile or insert history.
- `GET /guards/operational/current`: optional explicit current snapshot API, not additionally polled by Dashboard.
- `GET /guards/operational/history`: guard/site ID or name, explicit-offset date range, severity, active/completed; keyset pagination default20/max50.
- `GET /guards/operational/history/:id/actions`: independently paginated immutable actions. Initial embedded actions are max20 with an explicit more flag.
- `POST .../:id/acknowledge`, `POST .../:id/notes`: guards.manage, authenticated actor, effective tenant, preview and tenant-readonly restrictions. Stable request UUID provides safe retry; conflicting reuse returns409. Existing global RBAC and mutation auditing also remain in force.
- All reads require guards.view; no body/query tenant override. Company scope is in every history/action query. No-store responses. Mutation actor/name comes from authenticated context; never from the body.
- History identity/content is immutable, completed intervals and first acknowledgement cannot be rewritten; actions cannot be updated/deleted. Existing privileged database administrators remain outside application threat protection; the current runtime-role hardening is not claimed solved here.

## Dashboard

Accepted Guard card geometry/palette remains; scoped Attention/Critical additions take precedence. Actual duty count includes those severities; off-duty unresolved causes remain visible as separate guard cards. Risk cards precede normal cards while normal Site rows retain relative order. No guard is assigned a cause by Site alone. Current telemetry and history are separate. History is loaded only on demand and filtered/page requests, never on the current polling interval. The whole tenant/session/permission identity fences snapshots, dialogs and pending requests; denied history access clears the dialog. Transient missing/stale metadata retains labeled previously confirmed causes, not a confirmed zero or green status. Notes are rendered as React text.

## Proposed controlled deployment — after acceptance only

1. Recheck exact candidate identities, current production schema/migrations/ownership and explicit source-column types against this additive DDL. Rehearsal below uses isolated PostgreSQL17; CI uses18. It is not a claim that the real production catalog was inspected in this cycle.
2. Obtain verified production backup and demonstrate a usable restoration path before executing any production migration. Keep a prior Backend image and Dashboard artifact.
3. Apply the registered migration transactionally through the existing migration runner (5-second lock timeout; abort on unavailable source schema/locks). No source rows are rewritten. Migrator owns functions; PUBLIC execution of the ledger mutation function is revoked. For a future separate least-privilege runtime, explicitly grant required table/sequence/function privileges after reviewing its real identity; do not assume owner grants transfer.
4. Release Backend first, verify health, leader progress and authenticated tenant-scoped current/history contracts and existing `/guards/active` cards. Do not send test alerts. Check current states against authorized real sources read-only.
5. Release Dashboard only after Backend is verified. Existing old Dashboard ignores the additive field. New Dashboard with old/unavailable Backend marks operational assessment unknown and history unavailable rather than green.
6. Owner visual acceptance and approved live operational observations; this package uses synthetic data only.

Rollback: restore the prior Dashboard artifact first, then prior Backend image if necessary. Keep all ledger/outbox tables and history. Triggers are additive and continue capturing when the prior Backend runs; resuming this candidate drains receipts without duplicates. Do not drop tables, delete history or reverse the source incident/patrol lifecycle. An infrastructure outbox write failure can still fail its source transaction (like other database failures); the lock-contention rehearsal demonstrates ledger locks do not block source inserts. Monitor queue growth until a separately approved retention policy exists.

## Verification boundaries

Real isolated PostgreSQL tests cover source transitions, independent reasons, explicit ownership, concurrency, immutable audit, authenticated-context route authorization/tenant filters, restart in a separate Node process, GET nonmutation, manual/recurring/Random occurrences, corrections, pagination precision and synthetic dump/restore. They do not prove production backup quality, physical-device behavior or a connectivity/GPS SLA. Chromium uses synthetic intercepted API responses and cannot be described as a live production shift test. Full regression/CI identities, results and images are supplied in the acceptance evidence.
