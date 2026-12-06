# Operational ledger production-schema compatibility

## Authoritative ownership

A Guard has no `company_id`. Tenant ownership is exclusively
`guards.site_id -> sites.id -> sites.company_id`. No source-table column is added.
Session/patrol attribution still uses the explicit scheduled session at the source
Site. A same-Company assigned-Site move does not invalidate that proven session;
current assignment is the tenant boundary, not a replacement for session ownership.
A Panic is
linked explicitly through `incidents.guard_ref`, with incident Site/Company and
optional session association validated; same-Site presence never assigns a Panic.
An explicitly linked unresolved Panic can remain Critical after logout or a move
to another Site in the same Company. A move outside that tenant, missing assignment,
invalid session link or non-standard access invalidates the operational attribution,
not the source incident's status or resolution.

## Write and read boundaries

`guard_ops_owner_valid` is the shared source-ownership predicate. Creation takes
row-share locks on Guard, relevant Sites and optional session so concurrent
assignment changes cannot race the creation gate. Closing an existing attribution
is permitted after ownership disappears. Immutable historical Company, Guard,
Site, source start, observation and assessment-start values remain untouched.
Ownership invalidation closes only the assessment, with source end Unknown;
it does not manufacture an incident resolution or physical event end timestamp.

Reconciliation processes new Panic sources first, then a durable round-robin keyset page of at most 200 open
attributions before ordinary incremental work. The MATERIALIZED page bounds input
before ownership validation, even when all reviewed rows remain valid. Cleanup
retries safely after failure and keeps its cursor across restart. A full invalid
page contributes to backlog/stale status. Current and active-history reads
independently exclude invalid ownership before the worker closes those intervals;
completed historical records remain in their original tenant. GET does not write.
Administrator history/actions remain tenant-scoped and retain original RBAC and
read-only preview restrictions.

The transactional source outbox captures Guard assigned-Site/access-mode changes
with the previous Site, session ownership changes with the previous window and
relevant Site changes. Discovery queues bounded durable rescans for old/new scopes.
Corrections and completion receipts wake processing; they do not authorize ownership.
The existing production Site-identity trigger prohibits Company reassignment; this
protection is retained. The additive Site ownership receipt is defense in depth,
not a new supported Site reassignment workflow.

## Exact schema reproduction and complete review

The fixture `test/fixtures/guard-operational-production-schema.sql` is a schema-only
production PostgreSQL 18.6 dump captured on 2026-12-06. It contains all 61 public
tables and their original column types/defaults, constraints, indexes, functions
and triggers, with no operational rows, owners, grants, comments or connection
credentials. Only psql `restrict/unrestrict` transport directives are removed for
Node execution. The raw authenticated-console export SHA-256 is
`cdd6c6332ca226f1546fc4bd79bbead435b9e906bd529a79ba00c19ef902e89f`.
The reproducible fixture SHA-256 is
`f83a99449011da3b44d10be7af7f9022213acc4cf2f2c188bb58e9da9ae64fb6`.

The new PostgreSQL regression creates a dedicated empty database and restores the
whole fixture. It executes the actual migration runner with the 19 existing
migration names, checks all 10 new tables and index validity, then repeats the
runner to verify idempotence. It snapshots and compares all columns/defaults,
constraints, existing indexes and existing functions for every referenced source:
Companies, Sites, Guards, guard sessions, incidents, patrol points/schedules/logs/
corrections, Random days/occurrences, company inactive intervals and Users.
The migration runner's schema_migrations definition is restored unchanged.
Nullable Site names are explicitly represented as Unknown Site without rewriting
source rows. A recurring schedule with no authoritative created_at anchor is not
expanded or repeatedly scheduled for discovery; no anchor is invented.

Actual runtime reconciliation/discovery and HTTP history/action SQL are exercised
using exclusively synthetic rows satisfying production constraints, including
required Site identity, Random occurrence fields, correction reason/actor and
immutable Patrol rows. This detects shape and constraint differences omitted by
minimal synthetic schemas. Existing operational and clock fixtures also remove
the fictitious Guard tenant column and use actual assigned-Site relationships.

| Source | Compatibility finding / preserved contract |
| --- | --- |
| Guards / Sites / Companies | Guard tenant derived through assigned Site; company/role ownership and required Site identity constraints retained |
| Guard sessions | Integer identity; naive UTC/Athens writer provenance and naive wall-clock schedule windows retained |
| Incidents | bigint ID/Guard reference/Site reference, integer session reference; naive physical timestamps; explicit association required |
| Patrol schedules | Integer ID, **naive** created_at in production; existing Backend anchor/date expression retained unchanged |
| Patrol points / logs | Integer IDs; naive completion and scheduled timestamps; immutable log trigger retained |
| Patrol corrections | bigint identity, timestamptz corrected_at, required actor/reason/original_record; immutable corrections retained |
| Random days / occurrences | bigint identities; required Company/Site/point/day/sequence fields and unique/immutable source contracts retained |
| Company inactive intervals | timestamptz bounds and real is_company_operational_at function retained |
| Users / history actions | Integer user identity and existing tenant/RBAC/read-only checks retained |
| Ledger indexes/functions | New objects compile on complete source schema; existing objects are preserved; no extension required |

Tests cover cross-tenant and missing ownership, same-tenant Site moves, session
reassignment, delayed receipts/corrections, immutable history, concurrent changes,
read-time invalidation and nonmutation, acknowledgement/notes and actual history
pagination/filter SQL. The existing suites retain full timestamp/DST/eligibility
and 10,000-source-occurrence incremental scalability/Panic priority verification.
Heartbeat/GPS failure rules remain disabled. Local PostgreSQL is 17; final CI uses
PostgreSQL 18 with this same production-derived fixture. Neither exercise executes
against production or creates provider dispatch.

## Release boundary

This correction requires independent exact-HEAD acceptance before production
migration retry. Dashboard PR #31 stays unchanged. No production migration, merge,
deployment, source-row rewrite, environment/secret change or provider dispatch is
part of the correction. The previously verified protected logical backup is kept;
its freshness must be checked for the next authorized release, not rehearsed again
as an unrelated gate. It remains same-volume migration recovery, not independent
failure-domain disaster recovery.
