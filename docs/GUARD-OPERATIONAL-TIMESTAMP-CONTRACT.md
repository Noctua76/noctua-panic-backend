# Operational ledger production timestamp contract

Production catalog observed through authenticated Railway Console, 2026-12-06:
PostgreSQL18.6, database/writer session Etc/UTC; existing company timezone
Europe/Athens. Catalog evidence contains types/defaults only, no operational rows.
All changes below describe ledger interpretation/capture. Existing source values,
writer timing expressions, predicates and operational transitions are preserved.

| Source field | Actual production type/default | Authoritative writer/basis | Ledger treatment |
| --- | --- | --- | --- |
| incidents.trigger_time | timestamp without time zone / now() | Panic INSERT supplies $4::timestamptz; implicit storage cast uses database writer session timezone | Capture changed field with writer-zone UTC instant. Offset-bearing alternative types remain absolute. Legacy uncertified naive value is Unknown. |
| incidents.resolved_time | timestamp without time zone / NULL | Resolution UPDATE uses NOW(); database writer session timezone | Same capture contract; receipt and direct reconciliation use the same verified instant. |
| guard_sessions.login_time | timestamp without time zone / now() | Existing login INSERT explicitly writes NOW() AT TIME ZONE Europe/Athens; default alone cannot certify legacy records | One statement-bound writer marker; physical DST gap/fold is Unknown. Uncertified legacy/default-written naive login remains Unknown. |
| guard_sessions.logout_time | timestamp without time zone / NULL | Four NOW() writers and four explicit Athens writers; see inventory below | Every current application writer marks its own basis; unmarked or historical ambiguous provenance stays Unknown. No status/value heuristic. |
| guard_sessions.scheduled_shift_start/end | timestamp without time zone / NULL | Existing getScheduledShiftFromRules and SQL timestamp parameters | Preserve existing wall-clock ownership windows and overnight boundary semantics. These are scheduled boundaries, not measured physical guard events. |
| patrol_logs.scheduled_at | timestamp without time zone / NULL | Existing patrol occurrence/lifecycle $9 schedule parameter, company calendar | Preserve existing company timezone/calendar conversion and source identity. No physical-event inference from processing time. |
| patrol_logs.patrol_time | timestamp without time zone / now() | Existing QR completion INSERT writes NOW(), database writer session timezone | Capture physical completion instant at INSERT; both ordinary reconciliation and late fallback use verified receipt provenance. Confirmed completion closes assessment even if exact time is Unknown. |
| patrol_schedules.created_at | timestamp with time zone / now() | Existing schedule creation | Absolute anchor input; keep accepted created_at AT TIME ZONE company calendar expression unchanged. |
| patrol_schedules.start_time / scheduled_date / scheduled_time | time / date / time, without timezone | Existing recurring/manual calendar rules | Keep original local schedule generation, intervals, ordering, missed windows and PostgreSQL DST scheduling policy unchanged. |
| random_patrol_occurrences.scheduled_at | timestamp without time zone / NULL | Existing generator; immutable random_patrol_days.timezone | Keep site/tenant validation and occurrence calendar coordinate, including fallback when a completion receipt omits scheduled_at. |
| patrol_corrections.corrected_at | timestamp with time zone / now() | Existing correction transaction | Absolute instant; existing latest-correction ordering unchanged. |
| company_inactive_intervals.started_at/ended_at | timestamp with time zone / NULL | Existing company lifecycle | Absolute intervals; existing is_company_operational_at contract unchanged. |
| outbox captured_at | new ledger timestamptz / clock_timestamp() | Source transaction, immutable receipt | Capture time only; never substituted for a source event start/end. |
| ledger activated_at / observed_at / started_at / ended_at | new ledger timestamptz / clock_timestamp() or verified assessment closure | Existing monitor/ledger function | Assessment timestamps/durations only. Do not imply prior card visibility or historical assessments. |

## Existing guard writer inventory

| File / path | Existing logout expression | Preserved basis |
| --- | --- | --- |
| server.js / requireGuardAuth expired preview | NOW() | database session |
| server.js / temporary-access revocation | NOW() | database session |
| server.js / login expired preview closure | NOW() | database session |
| server.js / login auto-close previous sessions | NOW() | database session |
| server.js / expireGuardSessionsPastShiftGrace | NOW() AT TIME ZONE Europe/Athens | Athens wall |
| server.js / guard logout | NOW() AT TIME ZONE Europe/Athens | Athens wall |
| server.js / administrator guard password reset | NOW() AT TIME ZONE Europe/Athens | Athens wall |
| admin/companies.js / company shutdown | COALESCE(logout_time, NOW() AT TIME ZONE Europe/Athens), only where logout_time IS NULL | Athens wall |

Existing admin_sessions writers are a separate source and are not changed. The
single Guard login INSERT also marks its existing Athens expression. A GUC marker
contains the basis plus md5(current_query()); the source trigger accepts it only
for that statement. The marker is transaction-local and stores no SQL text or
credentials in receipts. The CASE returns exactly the original writer expression.

## Receipt, restart and historical uncertainty

The trigger appends `_time` metadata with a per-field `changed` boundary, UTC
instant (nullable), and verified basis. There are no earlier-receipt or ledger
queries in the source trigger. Five partial indexes contain real changed-field
boundaries, including Unknown boundaries. Unchanged receipts therefore do not
expand lookup work. Receipt-time recovery is limited to the receipt ID; a future
verified event cannot retroactively certify an earlier unknown clock. A later
Unknown change cannot be overwritten by an older equal raw timestamp. Existing
immutable receipts/history are never rewritten to manufacture provenance.

Offset-bearing data is intrinsically an instant. Naive physical session wall
times in the Athens DST gap or fold are Unknown unless an explicit offset proves
the instant. Schedule conversion retains the existing calendar policy and does
not change when a patrol is due, missed or scan-eligible. Legacy uncertified
naive source times remain null; source duration remains null when either endpoint
is unproven. Assessment and captured-transition durations retain their separate
existing meanings. An old Backend rollback continues capture/state recovery but
cannot certify its unmarked mixed-basis session clocks.

## Verification

The production-equivalent PostgreSQL suite uses naive incident/completion/session
columns, UTC database, Athens company, actual extracted expressions from all eight
logout writers, winter/summer and overnight cases, explicit offsets, DST physical
gap/fold, short-lived incident source durations, delayed receipts, closure behind
a bounded backlog, unproven legacy clocks, statement marker isolation and ordinary/
late completions. A further10,000 actual unchanged incident UPDATEs verify the
clock-boundary partial index and Panic-first processing. The previously accepted
eligibility, tenant/RBAC and complete10,000-occurrence pipeline tests remain in the
full Backend suite. Dashboard PR31 stays unchanged.
