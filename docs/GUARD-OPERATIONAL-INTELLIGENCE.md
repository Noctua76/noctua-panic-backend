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

Pool acquisition is bounded at 5 seconds, statements at 5 seconds, mutation locks at 2 seconds and monitor work has a 50-second cooperative budget (an already running statement can consume its remaining 5 seconds). Incident and ordinary receipt batches are each limited to200 per pass. Backlog, failures and a missed pair of monitor cycles result in unverified/stale assessment, never a healthy assertion. Technical freshness threshold 125 seconds = two monitor cycles plus one query deadline; it is not a guard connectivity rule.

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

1. Recheck exact candidate identities, current production schema/migrations/ownership and explicit source-column types against this additive DDL. Rehearsal below uses isolated PostgreSQL17; CI uses18. The final compatibility correction additionally restores the schema-only production export and runs the complete migration/runtime against it; see GUARD-OPERATIONAL-SCHEMA-COMPATIBILITY.md.
2. Obtain verified production backup and demonstrate a usable restoration path before executing any production migration. Keep a prior Backend image and Dashboard artifact.
3. Apply the registered migration transactionally through the existing migration runner (5-second lock timeout; abort on unavailable source schema/locks). No source rows are rewritten. Migrator owns functions; PUBLIC execution of the ledger mutation function is revoked. For a future separate least-privilege runtime, explicitly grant required table/sequence/function privileges after reviewing its real identity; do not assume owner grants transfer.
4. Release Backend first, verify health, leader progress and authenticated tenant-scoped current/history contracts and existing `/guards/active` cards. Do not send test alerts. Check current states against authorized real sources read-only.
5. Release Dashboard only after Backend is verified. Existing old Dashboard ignores the additive field. New Dashboard with old/unavailable Backend marks operational assessment unknown and history unavailable rather than green.
6. Owner visual acceptance and approved live operational observations; this package uses synthetic data only.

Rollback: restore the prior Dashboard artifact first, then prior Backend image if necessary. Keep all ledger/outbox tables and history. Triggers are additive and continue capturing when the prior Backend runs; resuming this candidate drains receipts without duplicates. Do not drop tables, delete history or reverse the source incident/patrol lifecycle. An infrastructure outbox write failure can still fail its source transaction (like other database failures); the lock-contention rehearsal demonstrates ledger locks do not block source inserts. Monitor queue growth until a separately approved retention policy exists.

## Verification boundaries

Real isolated PostgreSQL tests cover source transitions, independent reasons, explicit ownership, concurrency, immutable audit, authenticated-context route authorization/tenant filters, restart in a separate Node process, GET nonmutation, manual/recurring/Random occurrences, corrections, pagination precision and synthetic dump/restore. They do not prove production backup quality, physical-device behavior or a connectivity/GPS SLA. Chromium uses synthetic intercepted API responses and cannot be described as a live production shift test. Full regression/CI identities, results and images are supplied in the acceptance evidence.

## Targeted independent-review corrections — 6 December 2026

### Temporal contract

`source_started_at` and `source_ended_at` describe authoritative source facts, with separate `source_start_basis` / `source_end_basis`. Incident trigger/resolution, session login/logout and patrol completion timestamps remain distinct from receipt `captured_at`. A resolution timestamp absent from the source stays unknown; a receipt boundary is never relabeled an actual incident resolution timestamp.

`source_start_captured_at` / `source_end_captured_at` preserve the transactional receipt boundaries where available. `observed_at` / `started_at` and `ended_at` describe Backend observation/assessment. `assessment_duration_seconds` measures this assessment interval. Legacy `duration_seconds` remains a compatibility alias for assessment duration only. `source_duration_seconds` is returned only for a documented nonnegative source start/end interval. `captured_transition_duration_seconds` is separate and is not claimed to be an authoritative source duration. Neither assessment nor source duration establishes when a Dashboard card was actually visible.

A short incident processed after downtime retains its source interval and capture boundaries while its assessment interval can be milliseconds. Existing open sources observed at activation still do not create earlier assessment history. Unknown source ends/durations remain visibly Unknown. Source timestamp precision is preserved through SQL text parameters; pagination retains the accepted microsecond-safe cursor.

### Bounded work and durable reassessment

A patrol observation now has `next_evaluation_at`, `last_evaluated_at`, `terminal_at` and an evaluation priority. Completed observations without a history row become terminal just like completed observations with one. Unchanged missed causes also need no periodic work; overdue causes are due at the existing missed boundary. The indexed due queue selects at most200 observations, rather than repeatedly selecting all observations lacking a ledger row. Each evaluation and its durable next-due/terminal marker commit atomically.

Minimal correction and schedule-change receipts reuse the existing transactional outbox. Completion/correction/schedule receipts wake only related, company/site-scoped observations, including terminal observations. Woken changes are evaluated before older routine backlog. The latest authorized outcome correction takes precedence over an earlier raw completion; MISSED can therefore reopen a corrected interpretation and a later COMPLETED can close it, without deleting prior history. No source receipt can be rewritten or deleted; only its first processed marker can change.

New explicitly linked open Panic sources are handled before patrol discovery/history and before ordinary source backlog. Missing active-source/session anti-joins and closing-source queries each have a200-row bound and progress as rows are recorded/closed. Incident receipts and ordinary receipts use separate200-row batches. Discovery inserts at most200 new unique observations, never advances past unrecorded old slots, and does not revisit known observation outcomes. Source scans and tenant aggregate coverage remain SQL operations with5-second statement deadlines. The50-second monitor budget remains; a backlog is explicitly stale, never a successful assertion of normal operation. Bounded progress is not a promise that an arbitrary historical backlog completes in one60-second interval.

The real PostgreSQL scalability scenario seeds10,000 completed observations without history rows, evaluates them in progressing batches of at most200, verifies zero reevaluations on unchanged subsequent cycles/restart, observes a new Panic in the first cycle, checks a fresh correction while over9,000 older observations remain, and checks later corrections and cross-tenant noninterference. These are isolated synthetic receipts/rows, not production incidents.

### Coverage transparency

`coverage` is an additive tenant-scoped summary with `ambiguous_patrols`, `checked_at` and `limited` / `no_known_ambiguity`. Ambiguity is counted by distinct occurrence, not by duplicate owner rows. Dashboard displays a compact amber aggregate notice explicitly stating that no guard is assigned responsibility. Stale/unavailable coverage remains labeled; a tenant/session/permission change clears the previous tenant's summary. `no_known_ambiguity` is not a promise that disabled heartbeat/GPS rules or every source have complete coverage. Those rules remain disabled.

## Final upstream scalability correction — incremental discovery

The prior activation-to-now `OCCURRENCES_SQL` / `COVERAGE_SQL` reconstruction is removed. `operations/guard-operational-discovery.js` now separates source catalog progress, per-schedule generation, occurrence classification, related-change rescans and tenant coverage totals. The public contracts and Dashboard code are unchanged.

### Durable progress and bounded upstream work

- Source catalog bootstrap uses primary-key keysets, at most200 schedules and200 immutable Random occurrence records per pass. The bound is applied before source joins/expansion. Registering a source and advancing its catalog cursor commit atomically.
- Recurring schedules have durable `next_local_at` and `next_due_at`. The only SQL series is integer `generate_series(0, min(remaining_budget-1, available_slots-1))`, at most200 slots across schedule jobs in a pass. A large downtime window is never constructed first and limited afterward. Manual sources contribute one slot. Future schedules park until their actual due time.
- Generation inserts source occurrences and advances the schedule cursor in one transaction. Retry, restart or a repeated unchanged source receipt does not reset that cursor: a calendar/source fingerprint must change. A due backfill job is requeued fairly behind older waiting jobs; historical source data is not deleted or arbitrarily truncated.
- Distinct source occurrences are materialized independently of guard ownership. Their scheduled local coordinate, timezone, UTC source time and correction key remain available even if ownership is missing or ambiguous. A capped native timestamp-range GiST ownership lookup reads at most two qualifying session candidates, sufficient to distinguish zero/one/ambiguous ownership. It does not expand old session histories.
- Up to200 materialized occurrences are classified per pass. Up to200 related rows are selected by each pass's durable rescan budget. Composite scope/time/ID indexes support keyset rescans. Classified unchanged occurrences park; terminal observation evaluation remains incremental as previously accepted.
- The complete per-pass caps are independent:200 schedule-catalog rows,200 Random-catalog rows,200 expanded schedule slots,200 rescan rows,200 classified occurrences, at most400 owner candidates and200 observation evaluations. Thus registration of200 Random records and200 generated scheduled slots may materialize up to400 new facts in a pass. This is not a single200-row bound applied after unbounded work.
- Query statement deadlines remain5 seconds, and the monitor retains its50-second cooperative execution budget. Work in progress is explicitly stale until the bounded queues catch up. The unchanged60-second cadence is not a promise that a large historical backlog finishes within one interval.

### Incremental coverage and source changes

A per-occurrence `coverage_limited` flag and tenant `guard_operational_coverage_totals` are updated by deltas in the same classification transaction. Coverage reads use a tenant primary-key lookup; they do not reconstruct schedules or count historical occurrences every minute. The legacy runtime coverage fields are updated by the same deltas for compatibility. Ownership changes end only the outdated guard assessment with `ownership_reassessed`; immutable historical intervals remain, and a Panic incident is never resolved by that reassessment.

The existing transactional outbox captures schedule creation/calendar/active changes, Random occurrence creation, session ownership-window changes (including the old window), point activation, guard eligibility/assigned-Site changes, Site ownership changes, company timezone changes and company inactive-interval changes. New scopes are reassessed through durable bounded tasks. Completions and corrections use indexed occurrence/correction-key lookups. A receipt can therefore recover a lower source ID committed after a higher catalog watermark; correctness does not depend on sequence IDs committing in order. Late corrections for not-yet-discovered sources are read when those sources are classified.

Source calendar/activation changes may explicitly request a bounded historical replay. Unchanged steady-state cycles do not replay history. History and prior source facts are retained. The source key keeps the accepted legacy identity when unique; a civil-time suffix distinguishes a second source slot mapping to the same UTC instant during DST conversion, avoiding a lost source occurrence while preserving existing identities and the source calendar semantics.

### Actual complete-pipeline evidence

The new real PostgreSQL scenario creates10,000 hourly occurrences through an actual recurring schedule,1,250 disjoint scheduled-session windows and actual completion logs. It inserts no preconstructed observations or materialized occurrences for that source. It also creates actual tenant-two Random sources with ambiguous ownership. Separate Node-process recovery, unchanged warm cycles, late corrections, a lower-ID late commit, ownership-window updates and calendar changes are verified through the complete pipeline.

`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` evidence includes a historical200-slot page, an exhausted/future cursor, the indexed owner lookup, the due queue, the source catalog keyset and the tenant coverage lookup after historical growth. The test verifies the native ownership range index, bounded series output and zero repeated discovery/ownership classification in unchanged warm cycles. Exact measured work, timings, candidate tree hashes and final CI are in the new acceptance evidence. The earlier preconstructed-observation benchmark is retained as a separate regression, not used as proof of upstream discovery scalability.

No production migration is executed. New progress/materialization/summary tables and indexes are additions to the same unreleased candidate migration. Production catalog, index-build/locking and backup readiness remain release prerequisites after independent acceptance. Restore rehearsal covers the new cursor/job/occurrence/coverage/rescan tables in addition to the prior ledger and receipt tables. No Dashboard redesign, provider dispatch, new infrastructure or heartbeat/GPS failure rule is introduced.

### Final eligibility safety gate (2026-12-06)

Discovery and final due-observation evaluation share authoritative eligibility and
bounded (at most two qualifying scheduled-session candidates) ownership checks.
Company calendar eligibility uses the production `is_company_operational_at`
function; inactive points, absent/mismatched sources and Random timezone mismatch
cannot attribute Attention. Final evaluation requires exactly one current owner,
matching both the observation guard and session. A correction/completion receipt
only wakes evaluation; it cannot authorize an attribution. This remains true while
an occurrence waits behind a bounded discovery/rescan backlog. The late-completion
receipt fallback uses the same gate.

When eligibility or ownership is lost, only the existing patrol assessment closes.
Its immutable source/start/observation metadata remains intact, and no source-end
timestamp is inferred. A subsequently confirmed valid attribution creates a new
assessment. The unreleased ledger function permits closing an existing patrol
assessment even after guard/session eligibility changes; creation and non-patrol
paths retain their original validation gates. No production migration is executed.

The PostgreSQL regression now executes the exact production calendar SQL function
instead of an always-true stub, and verifies inactive/restored calendars, zero and
ambiguous owners, reassignment, guard eligibility, inactive points, late corrections
and completion receipts, including deferred discovery classification. Existing
10,000-observation and complete-source discovery benchmarks remain bounded and
retain Panic priority. Dashboard source and Heartbeat/GPS disabled rules are unchanged.
The original per-stage work caps and 50-second monitor budget remain intact.
Revalidation adds at most 200 final-observation checks per pass and at most one
check per late-completion receipt within the existing 200 ordinary-receipt cap;
each check uses indexed source lookups and at most two qualifying owner rows.
Discovery `ownerCandidates` counts discovery only, not these final safety checks.

### Production timestamp compatibility (2026-12-06)

Authenticated production catalog inspection establishes PostgreSQL 18.6, database
session timezone Etc/UTC and company timezone Europe/Athens. Incident trigger/end
and patrol completion columns are naive `timestamp`; the existing writers use
`timestamptz` inputs or `NOW()`, hence the writer database-session clock. Session
login/logout and shift boundaries are also naive, but login explicitly writes
Athens wall time and logout has four database-clock and four Athens-clock writers
(seven server paths, one company shutdown path). Session column defaults alone
cannot establish a particular legacy row's provenance.

The existing writer expressions and predicates remain unchanged in meaning.
Statement-bound transaction-local GUC markers annotate the eight logout writers
and one login writer; their CASE expressions return the original NOW/Athens value.
Markers are tied to md5(current_query()) and cannot carry over to a different
statement in the same transaction. The additive outbox trigger records `_time`
metadata: each field's real-change flag, verified UTC instant and clock basis.
Naive incident/completion changes use the writer session timezone. Marked session
changes use their explicit writer basis. Offset-bearing values remain instants.
Ambiguous/nonexistent physical wall times and unproven session clocks stay Unknown.
No source table timestamp is rewritten or normalized in place.

The trigger still performs only its bounded temporal computation and receipt
append; it does not read or lock the ledger or query earlier receipts on the
critical source transaction. Five partial B-tree indexes retain true per-field
change boundaries, including Unknown boundaries. Runtime receipt/reconciliation
lookups seek the latest matching change; unchanged events cannot cause scans of
an entity's receipt history. Receipt lookups are bounded by that receipt's ID, so
later information cannot manufacture provenance for an earlier unknown event.
A newer Unknown change takes precedence over an older verified equal raw value.

Discovery keeps the existing schedule/calendar expressions, shift wall-clock
ownership, missed thresholds and DST scheduling policy. Derived schedule boundaries
are distinguished from physical event times. Reconciliation and the late-completion
fallback use verified physical source clocks consistently. Completion existence is
separate from timestamp certainty: a confirmed completion still closes its patrol
assessment even when the exact physical completion time remains Unknown. Legacy
uncertified session login/logout or pre-activation naive incident timestamps may
therefore have null source instants; assessment timestamps and captured_at remain
separate. An old Backend rollback that does not emit writer markers preserves
capture/state recovery but cannot certify its mixed naive session clocks.

Production-equivalent tests use naive UTC incident/completion columns, both mixed
session writer expressions, winter/summer and overnight cases, explicit offsets,
DST gaps/folds, short events, delayed envelopes, bounded-backlog closure, indexed
clock history growth, eligibility/ownership and Panic-first preservation. The
existing timestamptz fixture remains a compatibility regression, not production
type evidence. Dashboard remains unchanged; Heartbeat/GPS rules remain disabled.

Logical production backup and isolated restore succeeded inside the existing
PostgreSQL volume with a consistent exported snapshot and all 61 table counts
matching. The temporary restore database was removed; production remains at 19
migrations with no operational-ledger tables. Dump mode600/directory700; no data
was exported. This is a verified migration recovery artifact on the same volume,
not independent-volume disaster recovery or an off-site encrypted backup. No plan
upgrade or new infrastructure was provisioned. The sanitized receipt and script
hash are included in the acceptance evidence. Obtain a fresh backup again if a
later release requires a more current recovery point.
