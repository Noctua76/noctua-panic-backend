const { PATROL_TIMING } = require("./lifecycle");
const { shiftInstant } = require("../operations/guard-shift-clock");
const { recurringSlots } = require("./recurring-slots");
const { scanOpensAt, scanClosesAt, occurrenceStatus, matchesPatrolCompletion } = require("./occurrence-window");

const PATROL_TYPE_LABELS = Object.freeze({
  recurring: "Routine Patrol",
  manual: "Extra Patrol",
  random: "Random Patrol",
});

const PATROL_STATUS_LABELS = Object.freeze({
  scheduled: "Scheduled",
  due_soon: "Due Soon",
  overdue: "Overdue",
  missed: "Missed",
  completed: "Completed",
  completed_late: "Completed Late",
});

const isoUtc = (instant) => `to_char((${instant}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const localTimestamp = (instant, zone) => `to_char((${instant}) AT TIME ZONE ${zone}, 'YYYY-MM-DD"T"HH24:MI:SS.MS')`;
const logCompletion = (log) => `CASE
  WHEN ${log}.completion_status = 'completed_late'
    OR (${log}.completion_status IS NULL AND ${log}.delay_minutes > 0) THEN 'completed_late'
  ELSE 'completed'
END`;

const storedLogType = `CASE WHEN pl.random_occurrence_id IS NOT NULL THEN 'random'
  ELSE COALESCE(pl.schedule_type, ps.schedule_type, 'recurring') END`;

const occurrenceKey = (type, scheduleId, randomId, scheduledLocal) => `CASE ${type}
  WHEN 'random' THEN 'random-missed-' || ${randomId}
  WHEN 'manual' THEN 'manual-missed-' || ${scheduleId}
  ELSE 'recurring-missed-' || ${scheduleId} || '-' || EXTRACT(EPOCH FROM ${scheduledLocal})
END`;

// Each read uses the same as-of instant and effective tenant. The generated
// Random wall time keeps its original generation zone even if the tenant's
// display zone is changed later.
function dashboardScope({ today = false, live = false, supervisor = false } = {}) {
  const dateAtOffset = minutes => `((as_of + INTERVAL '${minutes} minutes') AT TIME ZONE timezone)::date`;
  const fromDate = supervisor
    ? `COALESCE($4::date, ${dateAtOffset(-PATROL_TIMING.missedAfterMinutes)})`
    : today ? "COALESCE((as_of AT TIME ZONE timezone)::date, $4::date)" : "$4::date";
  const toDate = supervisor
    ? `COALESCE($5::date, ${dateAtOffset(PATROL_TIMING.scanOpenMinutesBefore)})`
    : today ? "COALESCE((as_of AT TIME ZONE timezone)::date, $5::date)" : "$5::date";
  return `
    patrol_scope AS (
      SELECT s.id AS site_id, s.company_id, s.name AS site_name, s.location AS site_location,
        s.site_code, s.status AS site_status,
        COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens') AS timezone,
        COALESCE($6::timestamptz, NOW()) AS as_of
      FROM sites s JOIN companies c ON c.id = s.company_id
      WHERE s.company_id = $1 AND ($2::int IS NULL OR s.id = $2)
        ${supervisor ? "AND s.status = 'active'" : live ? "AND s.status <> 'archived'" : ""}
    ),
    patrol_bounds AS (
      SELECT scope.*,
        ${fromDate} AS from_date,
        ${toDate} AS to_date
      FROM patrol_scope scope
    )
  `;
}

function dashboardOccurrenceCtes({ today = false, live = false, onlyRandom = false, supervisor = false } = {}) {
  const scheduledOccurrences = `
    SELECT b.site_id, ps.patrol_point_id AS point_id, pp.point_name, ps.id::bigint AS schedule_id,
      NULL::bigint AS random_occurrence_id, NULL::bigint AS day_id, NULL::int AS sequence_number,
      'recurring'::text AS schedule_type, slot.scheduled_local, b.timezone AS source_zone
    FROM patrol_bounds b
    JOIN patrol_schedules ps ON ps.site_id = b.site_id AND ps.schedule_type = 'recurring'
    JOIN patrol_points pp ON pp.id = ps.patrol_point_id AND pp.site_id = b.site_id AND pp.active
    CROSS JOIN LATERAL (
      SELECT (ps.created_at AT TIME ZONE b.timezone)::date + ps.start_time AS anchor
    ) seed
    CROSS JOIN LATERAL ${recurringSlots(
      "seed.anchor",
      "ps.interval_hours",
      "b.from_date",
      "COALESCE(b.to_date + INTERVAL '1 day', (b.as_of AT TIME ZONE b.timezone) + INTERVAL '1 microsecond')"
    )} AS slot(scheduled_local)
    WHERE ps.active AND ($3::int IS NULL OR pp.id = $3)

    UNION ALL

    SELECT b.site_id, ps.patrol_point_id, pp.point_name, ps.id::bigint,
      NULL::bigint, NULL::bigint, NULL::int,
      'manual', ps.scheduled_date + ps.scheduled_time, b.timezone
    FROM patrol_bounds b
    JOIN patrol_schedules ps ON ps.site_id = b.site_id AND ps.schedule_type = 'manual'
    LEFT JOIN patrol_points pp ON pp.id = ps.patrol_point_id AND pp.site_id = b.site_id
    WHERE ps.cancelled_at IS NULL AND ps.manual_status IS DISTINCT FROM 'cancelled'
      ${live ? "AND ps.active" : ""}
      AND ($3::int IS NULL OR ps.patrol_point_id = $3)
  `;
  return `${dashboardScope({ today, live, supervisor })},
    patrol_candidates AS (
      ${onlyRandom ? "" : `${scheduledOccurrences} UNION ALL`}
      SELECT b.site_id, rpo.patrol_point_id AS point_id, pp.point_name, NULL::bigint AS schedule_id,
        rpo.id AS random_occurrence_id, rpd.id AS day_id, rpo.sequence_number,
        'random'::text AS schedule_type, rpo.scheduled_at AS scheduled_local,
        rpd.timezone AS source_zone
      FROM patrol_bounds b
      JOIN random_patrol_days rpd ON rpd.site_id = b.site_id AND rpd.company_id = b.company_id
        AND (b.from_date IS NULL OR rpd.local_date >= b.from_date - 2)
        AND (b.to_date IS NULL OR rpd.local_date <= b.to_date + 2)
      JOIN random_patrol_occurrences rpo ON rpo.random_patrol_day_id = rpd.id
        AND rpo.site_id = rpd.site_id AND rpo.company_id = rpd.company_id
        AND rpo.patrol_point_id = rpd.patrol_point_id
      JOIN patrol_points pp ON pp.id = rpo.patrol_point_id AND pp.site_id = b.site_id
      WHERE ($3::int IS NULL OR pp.id = $3) ${live && !onlyRandom ? "AND pp.active" : ""}
    ),
    patrol_windows AS (
      SELECT p.*, b.company_id, b.site_name, b.site_location, b.timezone, b.as_of,
        timing.scheduled_instant,
        timing.scheduled_instant + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes' AS normal_deadline,
        owner.guard_session_id, owner.guard_name, owner.scheduled_shift_start, owner.scheduled_shift_end, owner.shift_end_at
      FROM patrol_candidates p
      JOIN patrol_bounds b USING (site_id)
      CROSS JOIN LATERAL (
        SELECT p.scheduled_local AT TIME ZONE p.source_zone AS scheduled_instant
      ) timing
      LEFT JOIN LATERAL (
        SELECT gs.id AS guard_session_id, g.full_name AS guard_name,
          gs.scheduled_shift_start, gs.scheduled_shift_end, ${shiftInstant("gs", "end")} AS shift_end_at
        FROM guard_sessions gs
        JOIN guards g ON g.id = gs.guard_id AND g.access_mode = 'standard'
        WHERE gs.site_id = p.site_id
          AND ${shiftInstant("gs", "end")} > ${shiftInstant("gs", "start")}
          AND timing.scheduled_instant >= ${shiftInstant("gs", "start")}
          AND timing.scheduled_instant < ${shiftInstant("gs", "end")}
        ORDER BY gs.login_time DESC, gs.id DESC
        LIMIT 1
      ) owner ON TRUE
      WHERE p.scheduled_local IS NOT NULL
        AND (b.from_date IS NULL OR (timing.scheduled_instant AT TIME ZONE b.timezone)::date >= b.from_date)
        AND (b.to_date IS NULL OR (timing.scheduled_instant AT TIME ZONE b.timezone)::date <= b.to_date)
        AND is_company_operational_at(b.company_id, p.scheduled_local, p.source_zone)
    ),
    patrol_occurrences AS (
      SELECT w.*,
        ${occurrenceKey("w.schedule_type", "w.schedule_id", "w.random_occurrence_id", "w.scheduled_local")} AS occurrence_key,
        ${isoUtc("w.scheduled_instant")} AS scheduled_at_utc,
        ${localTimestamp("w.scheduled_instant", "w.timezone")} AS scheduled_at_display,
        CASE
          WHEN log.id IS NOT NULL THEN ${logCompletion("log")}
          ELSE ${occurrenceStatus("w.as_of", "w.scheduled_instant", scanOpensAt("w.scheduled_instant"),
            scanClosesAt("w.scheduled_instant", "w.shift_end_at"))}
        END AS status,
        CASE WHEN w.shift_end_at < w.normal_deadline THEN 'shift_end' END AS missed_reason,
        log.id AS patrol_log_id, ${isoUtc("log.patrol_time AT TIME ZONE 'UTC'")} AS completed_at,
        log.completion_status, log.delay_minutes, log.guard_name AS completed_by
      FROM patrol_windows w
      LEFT JOIN LATERAL (
        SELECT pl.id, pl.patrol_time, pl.completion_status, pl.delay_minutes, g.full_name AS guard_name
        FROM patrol_logs pl
        LEFT JOIN guards g ON g.id = pl.guard_id AND g.site_id = pl.site_id
        WHERE pl.site_id = w.site_id AND pl.point_id = w.point_id
          AND ${matchesPatrolCompletion("pl", "w.schedule_type", "w.schedule_id", "w.scheduled_local", "w.random_occurrence_id")}
        ORDER BY pl.patrol_time DESC, pl.id DESC
        LIMIT 1
      ) log ON TRUE
    )
  `;
}

const completedPatrolCte = `
  completed_patrols AS (
    SELECT pl.id, pl.site_id, b.site_name, b.site_location, pl.point_id, pp.point_name,
      pl.guard_id, g.full_name AS guard_name, b.timezone,
      pl.patrol_time, ${isoUtc("timing.completed_instant")} AS completed_at_utc,
      ${localTimestamp("timing.completed_instant", "b.timezone")} AS completed_at_display,
      pl.scheduled_at, ${isoUtc("timing.scheduled_instant")} AS scheduled_at_utc,
      ${localTimestamp("timing.scheduled_instant", "b.timezone")} AS scheduled_at_display,
      pl.delay_minutes, pl.completion_status, pl.was_missed,
      ${storedLogType} AS schedule_type,
      ${occurrenceKey(storedLogType, "pl.schedule_id", "pl.random_occurrence_id", "source.scheduled_local")} AS occurrence_key,
      ${logCompletion("pl")} AS display_status,
      pl.latitude, pl.longitude, pl.accuracy
    FROM patrol_bounds b
    JOIN patrol_logs pl ON pl.site_id = b.site_id
    LEFT JOIN patrol_points pp ON pp.id = pl.point_id AND pp.site_id = pl.site_id
    LEFT JOIN guards g ON g.id = pl.guard_id AND g.site_id = pl.site_id
    LEFT JOIN patrol_schedules ps ON ps.id = pl.schedule_id AND ps.site_id = pl.site_id AND ps.patrol_point_id = pl.point_id
    LEFT JOIN random_patrol_occurrences rpo ON rpo.id = pl.random_occurrence_id
      AND rpo.site_id = pl.site_id AND rpo.company_id = b.company_id AND rpo.patrol_point_id = pl.point_id
    LEFT JOIN random_patrol_days rpd ON rpd.id = rpo.random_patrol_day_id
      AND rpd.site_id = b.site_id AND rpd.company_id = b.company_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(rpo.scheduled_at, pl.scheduled_at,
        CASE WHEN ps.schedule_type = 'manual' THEN ps.scheduled_date + ps.scheduled_time END) AS scheduled_local,
        COALESCE(rpd.timezone, b.timezone) AS source_zone
    ) source
    CROSS JOIN LATERAL (
      SELECT source.scheduled_local AT TIME ZONE source.source_zone AS scheduled_instant,
        pl.patrol_time AT TIME ZONE 'UTC' AS completed_instant
    ) timing
    WHERE pl.patrol_time IS NOT NULL AND ($3::int IS NULL OR pl.point_id = $3)
      AND is_company_operational_at(b.company_id, source.scheduled_local, source.source_zone)
      AND (b.from_date IS NULL OR (COALESCE(timing.scheduled_instant, timing.completed_instant) AT TIME ZONE b.timezone)::date >= b.from_date)
      AND (b.to_date IS NULL OR (COALESCE(timing.scheduled_instant, timing.completed_instant) AT TIME ZONE b.timezone)::date <= b.to_date)
  )
`;

const SUPERVISOR_PENDING_PATROLS_SQL = `
  WITH ${dashboardOccurrenceCtes({ live: true, supervisor: true })}
  SELECT site_id, json_agg(json_build_object(
    'occurrence_key', occurrence_key, 'point_name', point_name,
    'scheduled_at', scheduled_at_utc, 'timezone', timezone, 'status', status
  ) ORDER BY scheduled_instant, occurrence_key) AS upcoming_patrols
  FROM patrol_occurrences
  WHERE status IN ('due_soon', 'overdue')
  GROUP BY site_id
`;

const PATROL_SITES_SQL = `
  WITH ${dashboardOccurrenceCtes({ today: true, live: true })},
  ${completedPatrolCte},
  site_summary AS (
    SELECT b.site_id, b.site_code, b.site_name, b.site_location, b.site_status, b.timezone,
      (b.as_of AT TIME ZONE b.timezone)::date::text AS local_date,
      COUNT(pp.id) FILTER (WHERE pp.active)::int AS active_points,
      COUNT(pp.id) FILTER (WHERE pp.active AND pp.qr_token IS NOT NULL)::int AS generated_qrs,
      json_agg(json_build_object('point_id', pp.id, 'point_name', pp.point_name)
        ORDER BY pp.point_name, pp.id) FILTER (WHERE pp.id IS NOT NULL) AS patrol_points
    FROM patrol_bounds b LEFT JOIN patrol_points pp ON pp.site_id = b.site_id
    GROUP BY b.site_id, b.site_code, b.site_name, b.site_location, b.site_status, b.timezone, b.as_of
    HAVING COUNT(pp.id) FILTER (WHERE pp.active) > 0
  ),
  next_patrol AS (
    SELECT DISTINCT ON (site_id) site_id, occurrence_key, point_id, point_name, schedule_type, scheduled_at_utc, status
    FROM patrol_occurrences WHERE status IN ('scheduled', 'due_soon', 'overdue')
    ORDER BY site_id, scheduled_instant, occurrence_key
  ),
  queue AS (
    SELECT o.site_id, json_agg(json_build_object(
      'occurrence_key', o.occurrence_key, 'point_id', o.point_id, 'point_name', o.point_name,
      'schedule_type', o.schedule_type, 'scheduled_at', o.scheduled_at_utc, 'timezone', o.timezone,
      'status', o.status, 'missed_reason', o.missed_reason, 'shift_label', '24/7 Coverage',
      'delay_minutes', GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (o.as_of - o.scheduled_instant)) / 60))::int,
      'assigned_guard', assigned.full_name, 'guard_session_login', assigned.login_time
    ) ORDER BY o.scheduled_instant, o.occurrence_key) AS upcoming_patrols
    FROM patrol_occurrences o
    LEFT JOIN LATERAL (
      SELECT guards.full_name, gs.login_time
      FROM guard_sessions gs JOIN guards ON guards.id = gs.guard_id AND guards.access_mode = 'standard'
      WHERE gs.site_id = o.site_id AND gs.login_time <= o.scheduled_local
        AND (gs.logout_time IS NULL OR gs.logout_time >= o.scheduled_local)
      ORDER BY gs.login_time DESC LIMIT 1
    ) assigned ON TRUE
    WHERE o.status IN ('scheduled', 'due_soon', 'overdue', 'missed')
    GROUP BY o.site_id
  ),
  completed_ranked AS (
    SELECT c.*, ROW_NUMBER() OVER (PARTITION BY site_id ORDER BY patrol_time DESC, id DESC) AS position,
      COUNT(*) OVER (PARTITION BY site_id)::int AS total
    FROM completed_patrols c
  ),
  recent_completed AS (
    SELECT site_id, MAX(total) AS completed_count,
      json_agg(to_jsonb(c) - 'latitude' - 'longitude' - 'accuracy' - 'position' - 'total'
        ORDER BY patrol_time DESC, id DESC) AS completed_patrols
    FROM completed_ranked c WHERE position <= 6 GROUP BY site_id
  )
  SELECT s.*,
    last_scan.id AS last_patrol_id, last_scan.patrol_time AS last_patrol,
    last_scan.completed_at_utc AS last_patrol_utc, last_scan.display_status AS last_patrol_status,
    last_scan.schedule_type_display AS last_patrol_type, last_scan.point_name AS last_patrol_point,
    last_scan.guard_name AS last_patrol_guard, last_scan.accuracy AS last_patrol_accuracy,
    last_scan.latitude AS last_patrol_latitude, last_scan.longitude AS last_patrol_longitude,
    n.occurrence_key AS next_patrol_occurrence_key, n.point_id AS next_patrol_point_id,
    n.point_name AS next_patrol_point, n.schedule_type AS next_patrol_type,
    n.scheduled_at_utc AS next_patrol, COALESCE(n.status, 'not_scheduled') AS patrol_status,
    COALESCE(q.upcoming_patrols, '[]'::json) AS upcoming_patrols,
    COALESCE(c.completed_count, 0) AS completed_count,
    COALESCE(c.completed_patrols, '[]'::json) AS completed_patrols
  FROM site_summary s
  LEFT JOIN next_patrol n USING (site_id)
  LEFT JOIN queue q USING (site_id)
  LEFT JOIN recent_completed c USING (site_id)
  LEFT JOIN LATERAL (
    SELECT pl.*, pp.point_name, g.full_name AS guard_name, ${storedLogType} AS schedule_type_display,
      ${logCompletion("pl")} AS display_status, ${isoUtc("pl.patrol_time AT TIME ZONE 'UTC'")} AS completed_at_utc
    FROM patrol_logs pl
    LEFT JOIN patrol_points pp ON pp.id = pl.point_id AND pp.site_id = pl.site_id
    LEFT JOIN guards g ON g.id = pl.guard_id
    LEFT JOIN patrol_schedules ps ON ps.id = pl.schedule_id AND ps.site_id = pl.site_id AND ps.patrol_point_id = pl.point_id
    WHERE pl.site_id = s.site_id AND pl.patrol_time IS NOT NULL
    ORDER BY pl.patrol_time DESC, pl.id DESC LIMIT 1
  ) last_scan ON TRUE
  ORDER BY s.site_id
`;

const MISSED_PATROLS_SQL = `
  WITH ${dashboardOccurrenceCtes()}
  SELECT occurrence_key AS id, occurrence_key, site_id, site_name, site_location, point_id, point_name,
    scheduled_local AS scheduled_at, scheduled_at_utc, scheduled_at_display, timezone,
    schedule_type, status, guard_name, guard_session_id, scheduled_shift_start, scheduled_shift_end, missed_reason
  FROM patrol_occurrences
  WHERE status = 'missed' AND ($7 = 'all' OR schedule_type = $7)
  ORDER BY scheduled_instant DESC, occurrence_key LIMIT 300
`;

const COMPLETED_PATROLS_SQL = `
  WITH ${dashboardScope()}, ${completedPatrolCte}
  SELECT *
  FROM completed_patrols
  WHERE ($7 = 'all' OR schedule_type = $7) AND ($8 = 'all' OR display_status = $8)
  ORDER BY completed_at_utc DESC, id DESC LIMIT 300
`;

const RANDOM_PATROLS_SQL = `
  WITH ${dashboardOccurrenceCtes({ onlyRandom: true })}
  SELECT day_id, random_occurrence_id AS occurrence_id, (scheduled_instant AT TIME ZONE timezone)::date::text AS local_date,
    point_id AS patrol_point_id, point_name, sequence_number, schedule_type, timezone, scheduled_at_display AS scheduled_at,
    scheduled_at_utc, completed_at, delay_minutes, completion_status, completed_by AS guard_name, status
  FROM patrol_occurrences
  ORDER BY point_name, scheduled_instant, random_occurrence_id
`;

module.exports = {
  PATROL_TYPE_LABELS, PATROL_STATUS_LABELS, PATROL_SITES_SQL, SUPERVISOR_PENDING_PATROLS_SQL, MISSED_PATROLS_SQL,
  COMPLETED_PATROLS_SQL, RANDOM_PATROLS_SQL,
};
