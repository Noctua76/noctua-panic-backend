# Recurring discovery first-future cursor correction

Production baseline: Backend `52ff52ac2d708913c9049206719ae2b657edcea5`.
The correction changes only `operations/guard-operational-discovery.js`.
No migration, environment change, Dashboard or Guard change is required.

## Defect and correction

An empty bounded occurrence page can mean that the first eligible recurring slot
is still in the future. The old update reused the job's activation-floor cursor,
which remained in the past. Its next_due_at therefore stayed immediately due and
made BACKLOG_SQL report pending discovery while there was no due occurrence.

The occurrence source/bounds CTE is now shared by the existing occurrence query
and the cursor update. Empty pages persist exactly that CTE's first_at. Nonempty
pages still advance by one unchanged interval after the last consumed local slot.
The next due instant keeps the existing PostgreSQL AT TIME ZONE conversion. No
new slot, calendar, ownership or DST policy is introduced. Missing source bounds
remain unscheduled without inventing a timestamp.

## Existing production cursor recovery

The next ordinary autonomous monitor pass selects the already-due persisted job,
uses its saved local cursor together with the authoritative activation floor and
schedule anchor, and writes the actual next eligible coordinate. It needs no
signature change, source rewrite, migration or manual database update. If downtime
has made slots due, normal bounded pages consume them before advancing. Restart
keeps the existing durable cursor and receipt architecture. New Panic processing
still precedes discovery; the monitor interval and batch size are unchanged.

## Verification

The PostgreSQL regression restores the unchanged verified 61-table production
schema and complete approved ledger migration into isolated test databases. All
source tables, real company-calendar logic, constraints, ownership checks and
runtime queries execute in PostgreSQL. Only the test clock is controlled using
two test-only public now()/clock_timestamp() SQL functions and an explicit test
search_path, enabling precise before/at/after checks without waiting or modifying
production. These helpers exist only in the isolated test database.

Coverage:

- First-future slot from a nonaligned, microsecond activation floor.
- Unchanged cycles produce no discovery work or false backlog.
- No materialization immediately before the due instant; one at the boundary.
- A stale persisted production-style floor cursor heals after a separate Node
  process restart without a changed source or signature.
- 450 due source slots recover in pages of 200/200/50 with no gaps or duplicate
  source identities, while a new explicitly linked Panic is processed first.
- Winter overnight, summer offset, spring DST gap and fall DST fold preserve the
  existing native PostgreSQL slot conversion and do not materialize before due.
- Different tenant timezones and the real inactive-calendar function preserve
  tenant boundaries and prevent invalid Attention attribution.

Existing operational, 10,000-source-occurrence, ownership/eligibility and timestamp
regressions remain required, as does final exact-HEAD Backend CI on PostgreSQL 18.
No real provider dispatch, production query, cursor mutation, merge or deployment
is part of this correction. Stop at independent technical acceptance.
