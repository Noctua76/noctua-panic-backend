SET LOCAL lock_timeout = '5s';

-- Keep legacy wall times intact. Readers interpret missing instants in Athens,
-- the time zone used by the original check-in and session expiry.
ALTER TABLE guard_sessions
  ADD COLUMN IF NOT EXISTS scheduled_shift_start_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS scheduled_shift_end_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS scheduled_shift_timezone TEXT;

CREATE INDEX IF NOT EXISTS guard_ops_session_instant_window ON guard_sessions
  USING gist(tstzrange(scheduled_shift_start_at, GREATEST(scheduled_shift_start_at, scheduled_shift_end_at), '[)'))
  WHERE scheduled_shift_start_at IS NOT NULL AND scheduled_shift_end_at > scheduled_shift_start_at;

CREATE OR REPLACE VIEW guard_ops_shift_review_patrols AS
 SELECT h.company_id,h.site_id,h.guard_id,h.session_id,h.id AS history_id,h.guard_name,h.site_name,
        gs.scheduled_shift_start,gs.scheduled_shift_end,occ.timezone,occ.point_id,
        o.source_key,o.schedule_id,o.schedule_type,o.random_occurrence_id,o.scheduled_at,o.missed_at,
        h.started_at,h.observed_at,h.acknowledged_at,h.acknowledged_by
 FROM guard_operational_history h
 JOIN guard_operational_patrol_observations o ON (o.company_id,o.site_id,o.guard_id,o.session_id,o.source_key)
   =(h.company_id,h.site_id,h.guard_id,h.session_id,h.source_key)
 JOIN guard_operational_occurrences occ ON (occ.company_id,occ.site_id,occ.source_key)
   =(o.company_id,o.site_id,o.source_key)
 JOIN guard_sessions gs ON (gs.id,gs.site_id,gs.guard_id)=(o.session_id,o.site_id,o.guard_id)
 JOIN sites s ON (s.company_id,s.id)=(h.company_id,h.site_id) AND s.status<>'archived'
 JOIN companies co ON co.id=h.company_id AND co.status IN ('active','pilot')
 WHERE h.source_type='patrol' AND h.reason_code='PATROL_MISSED' AND h.ended_at IS NULL
   AND o.terminal_at IS NULL AND occ.owner_count=1 AND NOT occ.coverage_limited
   AND occ.scheduled_at=o.scheduled_at
   AND occ.scheduled_at >= COALESCE(gs.scheduled_shift_start_at, gs.scheduled_shift_start AT TIME ZONE 'Europe/Athens')
   AND occ.scheduled_at < COALESCE(gs.scheduled_shift_end_at, gs.scheduled_shift_end AT TIME ZONE 'Europe/Athens')
   AND COALESCE(gs.scheduled_shift_end_at, gs.scheduled_shift_end AT TIME ZONE 'Europe/Athens') <= transaction_timestamp()
   AND o.missed_at<=transaction_timestamp()
   AND guard_ops_owner_valid(h.company_id,h.guard_id,h.site_id,h.session_id,h.source_type,h.incident_id);
