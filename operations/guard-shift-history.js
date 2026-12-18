const { shiftInstant, shiftAccessOpen, shiftAccessExpiry } = require("./guard-shift-clock");

const displayTime = (instant, zone = "shift.timezone") =>
  `to_char((${instant}) AT TIME ZONE ${zone}, 'YYYY-MM-DD"T"HH24:MI:SS.MS')`;
const legacyTime = timestamp => `to_char(${timestamp}, 'YYYY-MM-DD"T"HH24:MI:SS.MS')`;

const shiftHistorySql = `
  WITH company AS (
    SELECT id, COALESCE(NULLIF(timezone, ''), 'Europe/Athens') AS timezone, NOW() AS as_of
    FROM companies WHERE id = $1
  ),
  scope AS (
    SELECT company.*, COALESCE($2::date, (as_of AT TIME ZONE timezone)::date) AS day
    FROM company
  ),
  scheduled_rows AS MATERIALIZED (
    SELECT ss.*, s.company_id, s.name AS site_name, s.location AS site_location,
      scope.timezone, scope.as_of, scope.day,
      ss.scheduled_start AT TIME ZONE scope.timezone AS fallback_start,
      ss.scheduled_end AT TIME ZONE scope.timezone AS fallback_end
    FROM scope
    JOIN sites s ON s.company_id = scope.id
    JOIN scheduled_shifts ss ON ss.site_id = s.id
    WHERE ss.scheduled_end > scope.day - 2 AND ss.scheduled_start < scope.day + 3
  ),
  linked_windows AS MATERIALIZED (
    SELECT scheduled.id AS source_id, scheduled.site_id, link.guard_session_id, link.guard_id,
      link.overlap_start, link.overlap_end,
      CASE WHEN ${shiftInstant("gs", "end")} > ${shiftInstant("gs", "start")}
        THEN ${shiftInstant("gs", "start")} ELSE scheduled.fallback_start END AS starts_at,
      CASE WHEN ${shiftInstant("gs", "end")} > ${shiftInstant("gs", "start")}
        THEN ${shiftInstant("gs", "end")} ELSE scheduled.fallback_end END AS ends_at
    FROM scheduled_rows scheduled
    JOIN scheduled_shift_sessions link ON link.scheduled_shift_id = scheduled.id
    JOIN guard_sessions gs ON gs.id = link.guard_session_id
      AND gs.guard_id = link.guard_id AND gs.site_id = scheduled.site_id
  ),
  shift_candidates AS (
    SELECT DISTINCT source_id, site_id, starts_at, ends_at, TRUE AS has_sessions
    FROM linked_windows
    UNION ALL
    SELECT scheduled.id, scheduled.site_id, scheduled.fallback_start, scheduled.fallback_end, FALSE
    FROM scheduled_rows scheduled
    WHERE NOT EXISTS (SELECT 1 FROM linked_windows link WHERE link.source_id = scheduled.id)
  ),
  shifts AS MATERIALIZED (
    SELECT DISTINCT ON (scheduled.site_id, candidate.starts_at, candidate.ends_at)
      scheduled.*, candidate.starts_at, candidate.ends_at,
      (candidate.starts_at AT TIME ZONE scheduled.timezone)::date::text AS shift_date,
      scheduled.site_id || ':' ||
        to_char(candidate.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || ':' ||
        to_char(candidate.ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS shift_key
    FROM shift_candidates candidate
    JOIN scheduled_rows scheduled ON scheduled.id = candidate.source_id
    WHERE CASE WHEN $2::date IS NOT NULL
      THEN (candidate.starts_at AT TIME ZONE scheduled.timezone)::date = scheduled.day
      ELSE candidate.ends_at > (scheduled.day::timestamp AT TIME ZONE scheduled.timezone)
        AND candidate.starts_at < ((scheduled.day + INTERVAL '31 hours') AT TIME ZONE scheduled.timezone)
    END
    ORDER BY scheduled.site_id, candidate.starts_at, candidate.ends_at, candidate.has_sessions DESC, scheduled.id
  ),
  session_spans AS MATERIALIZED (
    SELECT DISTINCT ON (shift.shift_key, link.guard_session_id)
      shift.shift_key, link.guard_session_id, link.guard_id,
      COALESCE(sg.full_name, sg.username, 'Unknown Guard') AS guard_name,
      gs.login_time, gs.logout_time, events.login_at, events.logout_at,
      GREATEST(shift.starts_at, COALESCE(events.login_at,
        link.overlap_start AT TIME ZONE COALESCE(gs.scheduled_shift_timezone, 'Europe/Athens'))) AS covers_from,
      LEAST(shift.ends_at, shift.as_of,
        CASE WHEN gs.logout_time IS NULL THEN shift.as_of ELSE COALESCE(events.logout_at,
          link.overlap_end AT TIME ZONE COALESCE(gs.scheduled_shift_timezone, 'Europe/Athens')) END) AS covers_to,
      (events.login_at IS NOT NULL OR link.overlap_start IS NOT NULL)
        AND (gs.logout_time IS NULL OR events.logout_at IS NOT NULL OR link.overlap_end IS NOT NULL) AS has_span,
      CASE
        WHEN gs.logout_time IS NOT NULL THEN 'closed'
        WHEN NOT ${shiftAccessOpen("gs", "shift.as_of")} THEN 'expired'
        ELSE 'active'
      END AS session_status,
      ${shiftAccessExpiry("gs")} AS access_expires_at,
      gs.last_heartbeat > (shift.as_of AT TIME ZONE 'Europe/Athens') - INTERVAL '90 seconds' AS recent_heartbeat
    FROM shifts shift
    JOIN linked_windows link ON link.site_id = shift.site_id
      AND link.starts_at = shift.starts_at AND link.ends_at = shift.ends_at
    JOIN guard_sessions gs ON gs.id = link.guard_session_id
    LEFT JOIN guards sg ON sg.id = link.guard_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(gs.attendance_login_at,
          guard_ops_source_time('session', 'login_time', to_jsonb(gs)->>'login_time', gs.id::text)) AS login_at,
        COALESCE(gs.attendance_logout_at,
          guard_ops_source_time('session', 'logout_time', to_jsonb(gs)->>'logout_time', gs.id::text)) AS logout_at
    ) events
    ORDER BY shift.shift_key, link.guard_session_id, (link.source_id = shift.id) DESC, link.source_id
  ),
  coverage AS (
    SELECT span.shift_key, COUNT(*) AS linked_count, MIN(span.login_at) AS first_login_at,
      MAX(span.logout_at) AS last_logout_at,
      BOOL_OR(span.session_status = 'active') AS access_active,
      BOOL_OR(span.session_status = 'active' AND span.recent_heartbeat) AS recently_online,
      range_agg(tstzrange(span.covers_from, span.covers_to, '[)')) FILTER (
        WHERE span.has_span AND span.covers_to > span.covers_from
      ) AS covered
    FROM session_spans span GROUP BY span.shift_key
  ),
  measures AS (
    SELECT shift.*, c.first_login_at, c.last_logout_at,
      COALESCE(c.access_active, FALSE) AS online, COALESCE(c.recently_online, FALSE) AS is_currently_online,
      GREATEST(0, EXTRACT(EPOCH FROM (shift.ends_at - shift.starts_at))) AS scheduled_seconds,
      COALESCE(
        (SELECT SUM(EXTRACT(EPOCH FROM (upper(r) - lower(r)))) FROM unnest(c.covered) r),
        CASE WHEN c.linked_count IS NULL THEN GREATEST(0, shift.coverage_minutes) * 60 ELSE 0 END
      ) AS covered_seconds,
      lower(c.covered) AS first_covered_at, upper(c.covered) AS last_covered_at,
      c.linked_count IS NULL AS legacy_summary
    FROM shifts shift LEFT JOIN coverage c USING (shift_key)
  ),
  evaluated AS (
    SELECT m.*,
      CASE WHEN m.as_of < m.starts_at THEN 'scheduled'
        WHEN m.as_of >= m.ends_at THEN 'finished'
        WHEN m.online THEN 'on_duty'
        WHEN m.covered_seconds > 0 THEN 'in_progress'
        ELSE 'no_guard' END AS operational_status,
      CASE WHEN m.as_of < m.ends_at THEN 'pending'
        WHEN m.covered_seconds = 0 THEN 'missed'
        WHEN (m.legacy_summary AND m.coverage_status = 'completed')
          OR (m.first_covered_at <= m.starts_at + INTERVAL '15 minutes'
            AND m.last_covered_at >= m.ends_at - INTERVAL '15 minutes'
            AND m.covered_seconds >= m.scheduled_seconds - 1200) THEN 'completed'
        ELSE 'partial_coverage' END AS evaluation_status
    FROM measures m
  ), response_rows AS (
  SELECT shift.id, shift.shift_key, shift.company_id,
    COALESCE((session_details.items->-1->>'guard_id')::bigint, shift.guard_id) AS guard_id,
    COALESCE(session_details.items->-1->>'guard_name', g.full_name, g.username, 'No Login') AS full_name, shift.site_id, shift.site_name, shift.site_location,
    shift.timezone, shift.shift_date, shift.as_of,
    shift.starts_at AS shift_start_at, shift.ends_at AS shift_end_at,
    ${displayTime("shift.starts_at")} AS shift_start, ${displayTime("shift.ends_at")} AS shift_end, shift.shift_label,
    shift.first_login_at AS check_in_at, CASE WHEN NOT shift.online THEN shift.last_logout_at END AS check_out_at,
    COALESCE(${displayTime("shift.first_login_at")}, session_details.items->0->>'login_time',
      CASE WHEN shift.legacy_summary THEN ${legacyTime("shift.actual_login_time")} END) AS check_in_time,
    CASE WHEN NOT shift.online THEN COALESCE(${displayTime("shift.last_logout_at")},
      session_details.items->-1->>'logout_time',
      CASE WHEN shift.legacy_summary THEN ${legacyTime("shift.actual_logout_time")} END) END AS check_out_time,
    shift.updated_at AS last_seen,
    COALESCE((session_details.items->-1->>'guard_session_id')::bigint,
      CASE WHEN shift.legacy_summary THEN shift.guard_session_id END) AS guard_session_id,
    shift.created_at,
    FLOOR(shift.scheduled_seconds / 60)::int AS shift_minutes,
    totals.minutes AS coverage_minutes, totals.minutes AS live_coverage_minutes,
    FLOOR(shift.scheduled_seconds / 60)::int - totals.minutes AS uncovered_minutes,
    totals.percent AS coverage_percent, totals.percent AS live_coverage_percent,
    CASE WHEN shift.first_login_at IS NOT NULL THEN
      GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (shift.first_login_at - shift.starts_at)) / 60))::int
      WHEN shift.first_covered_at IS NOT NULL THEN
        GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (shift.first_covered_at - shift.starts_at)) / 60))::int
      WHEN shift.legacy_summary THEN shift.login_delay_minutes END AS login_delay_minutes,
    CASE WHEN shift.last_logout_at IS NOT NULL AND NOT shift.online THEN
      GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (shift.last_logout_at - shift.ends_at)) / 60))::int
      WHEN shift.legacy_summary THEN shift.logout_delay_minutes END AS logout_delay_minutes,
    CASE WHEN shift.last_covered_at IS NOT NULL AND NOT shift.online THEN
      GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (shift.ends_at - shift.last_covered_at)) / 60))::int
      WHEN shift.legacy_summary THEN shift.early_logout_minutes END AS early_logout_minutes,
    shift.online, shift.is_currently_online, shift.operational_status, shift.evaluation_status,
    CASE WHEN shift.operational_status = 'finished' THEN shift.evaluation_status ELSE shift.operational_status END AS display_status,
    CASE WHEN shift.evaluation_status = 'pending' THEN shift.operational_status ELSE shift.evaluation_status END AS coverage_status,
    COALESCE(session_details.items, '[]'::json) AS sessions
  FROM evaluated shift
  LEFT JOIN guards g ON g.id = shift.guard_id
  CROSS JOIN LATERAL (
    SELECT FLOOR(LEAST(shift.covered_seconds, shift.scheduled_seconds) / 60)::int AS minutes,
      COALESCE(ROUND(LEAST(shift.covered_seconds, shift.scheduled_seconds)
        * 100 / NULLIF(shift.scheduled_seconds, 0), 2), 0) AS percent
  ) totals
  LEFT JOIN LATERAL (
    SELECT json_agg(json_build_object(
      'guard_session_id', span.guard_session_id, 'guard_id', span.guard_id, 'guard_name', span.guard_name,
      'login_at', span.login_at, 'logout_at', span.logout_at, 'session_status', span.session_status,
      'access_expires_at', span.access_expires_at,
      'login_time', COALESCE(${displayTime("span.login_at")}, ${legacyTime("span.login_time")}),
      'logout_time', COALESCE(${displayTime("span.logout_at")}, ${legacyTime("span.logout_time")}),
      'overlap_start', ${displayTime("CASE WHEN span.has_span THEN span.covers_from END")},
      'overlap_end', ${displayTime("CASE WHEN span.has_span AND span.logout_time IS NOT NULL THEN span.covers_to END")},
      'coverage_minutes', CASE WHEN span.has_span THEN
        GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (span.covers_to - span.covers_from)) / 60))::int ELSE 0 END
    ) ORDER BY span.covers_from, span.guard_session_id) AS items
    FROM session_spans span WHERE span.shift_key = shift.shift_key
  ) session_details ON TRUE
  )
  SELECT scope.timezone, scope.day::text AS day,
    COALESCE((SELECT json_agg(r ORDER BY r.shift_start_at, r.shift_key) FROM response_rows r), '[]'::json) AS shifts
  FROM scope
`;

function isShiftHistoryDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

module.exports = { shiftHistorySql, isShiftHistoryDay };
