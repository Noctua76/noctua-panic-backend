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
