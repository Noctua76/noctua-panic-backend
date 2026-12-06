# Operational history and shift punctuality

The existing operational ledger and transactional session outbox are reused. No migration, backfill, new monitor, notifications or severity rules are introduced. A recorded arrival deviation is not an active operational cause.

## Sources and uncertainty

- Actual start/end: accepted ledger `source_started_at` / `source_ended_at`; never Backend observation timestamps.
- Scheduled start/end: the earliest session INSERT outbox receipt, matching the history guard/site/session. Its `_previous_window` must be explicitly JSON null. Later update receipts, live site shift rules and today's assignments are never used to reconstruct an old schedule. The recorded session binding is authoritative; competing current sessions are not arbitrarily selected on the current card.
- Session scheduled wall clocks are Europe/Athens, matching `getScheduledShiftFromRules` and its actual writer. Ambiguous/nonexistent DST wall coordinates remain Unknown via the existing strict decoder.
- A captured Site company transfer between session insertion and assessment creation disqualifies schedule reuse in the new tenant; the original historical assessment is preserved.
- Missing insertion receipts, missing/invalid windows, mismatched ownership or missing actual source time cannot certify punctuality. Schedule Unknown is shown. No historical schedule is inferred before ledger activation.
- Signed deviation records all seconds relative to the captured schedule; positive starts up to the existing 15-minute tolerance are explicitly Within tolerance, not Late. The constant is shared with the existing login handover mechanism. Early starts are descriptive, not an escalation.
- Live duration starts at authoritative actual login; completed duration needs an authoritative end. Administrative assessment closure without a known logout does not invent an actual shift end.

## Contracts and performance

Additive `shift` on history DUTY_SESSION entries and `duty_sessions` on current operational rows. Source receipts are located through the existing `guard_ops_capture_lookup` index. History remains server paginated; current requests read only active ledger session rows. Existing RBAC, tenant filters and owner validity checks remain unchanged. The monitor, discovery cursors, Panic path and source timestamp functions are untouched.

Dashboard primary information distinguishes source event time from assessment lifecycle. All existing identifiers, capture times, lifecycle actions, uncertainty explanations and assessment durations remain in collapsed native Technical Details. Notes and acknowledgement remain unchanged and accessible.

Rollout: Backend first (additive, no schema/secret change), then Dashboard. Old Backend responses safely show Schedule Unknown. Existing heartbeat/GPS failure rules remain disabled.


## Operational report export

The same server-side history filter builder is shared by the UI and both PDF endpoints. Individual event/session records and complete filtered result sets use the existing Aegis Link A4 `pdfShell` / `sendPdf` infrastructure. Print opens its authenticated PDF in the viewer, with no credentials in the URL. Optional Technical Details are server rendered and escaped.

Exports require both `guards.view` and `exports.view`; read-only Preview Access and read-only tenant contexts are denied server-side. The effective tenant is never accepted from client query parameters. Active invalid ownership is excluded by the existing predicate; completed immutable history remains in its original tenant. A repeatable-read, read-only snapshot binds report records, every administrator note/action, acknowledgement actor and generation time. Stale assessments are explicitly disclosed.

Reuse existing bulk-report limit: 50 records. More matches cause HTTP 413, with no silent truncation. Total action budget is 2,000, HTML budget 2 MiB; excess requires narrower filters. Existing `(company_id,history_id,id)` indexes provide bounded per-record action reads with a shared remaining budget; there is no unbounded global historical action sort. Database statements retain the existing 5-second timeout; action retrieval has an additional 10-second budget. Maximum two renderers per process; Chrome launch/content/PDF each have 15-second limits and browser cleanup. External renderer requests and JavaScript are blocked. No persistent report data, new infrastructure, migration or provider dispatch is introduced.

Frontend PDF requests use authenticated headers, applied filters (not visible-page cursor), a 60-second timeout and binary content-type validation. Pending requests, preview windows and blob URLs are cleared on modal/tenant/permission changes. Downloads are explicitly authorized exports, not a way to bypass Preview Access.
