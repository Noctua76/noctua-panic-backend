// Existing login handover / no-login delay tolerance. Presentation only: a
// completed arrival never creates or prolongs an operational Attention cause.
const SHIFT_LOGIN_GRACE_MINUTES = 15;
// The first captured INSERT is the immutable session schedule binding. Never
// consult today's mutable site rules or a later receipt to reconstruct it.
const SESSION_SNAPSHOT_JOIN = `LEFT JOIN LATERAL (
 SELECT e.payload, e.id, e.captured_at FROM guard_operational_source_events e
 WHERE e.source_type='session' AND e.payload->>'id'=h.session_id::text
 ORDER BY e.captured_at,e.id LIMIT 1
) shift_receipt ON h.source_type='session'`;
const snapshotInstant = boundary => `COALESCE(
 guard_ops_time_decode(shift_receipt.payload->>'scheduled_shift_${boundary}_at',NULL),
 guard_ops_time_decode(shift_receipt.payload->>'scheduled_shift_${boundary}','Europe/Athens',true))`;
const SESSION_SNAPSHOT_FIELDS = `CASE WHEN h.source_type='session'
 AND shift_receipt.payload ? '_previous_window' AND shift_receipt.payload->'_previous_window'='null'::jsonb
 AND shift_receipt.payload->>'guard_id'=h.guard_id::text AND shift_receipt.payload->>'site_id'=h.site_id::text
 AND NOT EXISTS(SELECT 1 FROM guard_operational_source_events moved WHERE moved.source_type='site' AND moved.payload->>'id'=h.site_id::text AND moved.captured_at>=shift_receipt.captured_at AND moved.captured_at<=h.started_at)
 THEN jsonb_build_object('receipt_id',shift_receipt.id,'captured_at',shift_receipt.captured_at,
 'deviation_seconds',EXTRACT(EPOCH FROM(h.source_started_at-${snapshotInstant('start')})),
 'timezone',shift_receipt.payload->>'scheduled_shift_timezone',
 'scheduled_start',${snapshotInstant('start')},
 'scheduled_end',${snapshotInstant('end')}) END AS shift_snapshot`;
function shiftPunctuality(row) {
 const snapshot=row.shift_snapshot;
 const instant=value=>value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : null;
 const actual=instant(row.source_started_at), end=instant(row.source_ended_at);
 const start=instant(snapshot?.scheduled_start), scheduledEnd=instant(snapshot?.scheduled_end);
 const reliable=!!start && !!scheduledEnd && scheduledEnd>start;
 const delta=reliable&&actual ? (Number.isFinite(snapshot.deviation_seconds)?snapshot.deviation_seconds:(Date.parse(actual)-Date.parse(start))/1000) : null;
 return {session_id:row.session_id,site_id:row.site_id, schedule_status:reliable?'recorded_session_schedule':'unknown',
 scheduled_start:reliable?start:null,scheduled_end:reliable?scheduledEnd:null,
 actual_start:actual,actual_end:end,assessment_ended:!!row.ended_at,
 deviation_seconds:delta,punctuality:delta===null?'schedule_unknown':delta<0?'early':delta===0?'on_time':delta<=SHIFT_LOGIN_GRACE_MINUTES*60?'within_tolerance':'late',
 tolerance_seconds:SHIFT_LOGIN_GRACE_MINUTES*60,receipt_id:reliable?snapshot.receipt_id:null,
 schedule_basis:reliable?(snapshot.timezone?'Original session INSERT receipt; '+snapshot.timezone:'Original session INSERT receipt; Europe/Athens wall clock'):'No unambiguous original session schedule receipt',
 historical_deviation:true};
}
module.exports={SHIFT_LOGIN_GRACE_MINUTES,SESSION_SNAPSHOT_JOIN,SESSION_SNAPSHOT_FIELDS,shiftPunctuality};
