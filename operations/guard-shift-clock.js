const { SHIFT_LOGIN_GRACE_MINUTES } = require("./guard-shift-punctuality");

const LEGACY_SHIFT_TIMEZONE = "Europe/Athens";
const SESSION_GRACE_MINUTES = 15;

function shiftInstant(alias, boundary) {
  return `COALESCE(${alias}.scheduled_shift_${boundary}_at,
    ${alias}.scheduled_shift_${boundary} AT TIME ZONE '${LEGACY_SHIFT_TIMEZONE}')`;
}

function shiftContains(alias, instant) {
  return `(
    (${alias}.scheduled_shift_start_at IS NULL
      AND ${alias}.scheduled_shift_start IS NOT NULL
      AND ${alias}.scheduled_shift_end > ${alias}.scheduled_shift_start
      AND tsrange(${alias}.scheduled_shift_start,
        GREATEST(${alias}.scheduled_shift_start, ${alias}.scheduled_shift_end), '[)')
        @> (${instant} AT TIME ZONE '${LEGACY_SHIFT_TIMEZONE}')
      AND ${instant} >= ${shiftInstant(alias, "start")}
      AND ${instant} < ${shiftInstant(alias, "end")})
    OR (${alias}.scheduled_shift_start_at IS NOT NULL
      AND ${alias}.scheduled_shift_end_at > ${alias}.scheduled_shift_start_at
      AND tstzrange(${alias}.scheduled_shift_start_at,
        GREATEST(${alias}.scheduled_shift_start_at, ${alias}.scheduled_shift_end_at), '[)') @> ${instant})
  )`;
}

function shiftAccessExpiry(alias) {
  const grace = `INTERVAL '${SESSION_GRACE_MINUTES} minutes'`;
  // Legacy access compared the wall clock plus grace, not the UTC instant plus grace.
  return `COALESCE(${alias}.scheduled_shift_end_at + ${grace},
    (${alias}.scheduled_shift_end + ${grace}) AT TIME ZONE '${LEGACY_SHIFT_TIMEZONE}')`;
}

function shiftAccessOpen(alias, now = "NOW()") {
  return `(${shiftAccessExpiry(alias)} IS NULL OR ${now} < ${shiftAccessExpiry(alias)})`;
}

// Resolve date, overnight boundaries and DST in the same PostgreSQL time zone
// as patrol occurrences. Select the upcoming shift first during handover.
function selectShiftAtCheckIn(rules, timezone, now) {
  return `
    SELECT shift_start, shift_end, start_at, end_at, label
    FROM (
      SELECT day.local_day + times.start_time AS shift_start,
        day.local_day + times.end_time + CASE WHEN times.end_time < times.start_time
          THEN INTERVAL '1 day' ELSE INTERVAL '0 days' END AS shift_end,
        times.start_label || '–' || times.end_label AS label, rule.ordinality
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${rules}->'shifts') = 'array'
        THEN ${rules}->'shifts' ELSE '[]'::jsonb END)
        WITH ORDINALITY AS rule(value, ordinality)
      CROSS JOIN generate_series(-1, 1) AS offset_day(n)
      CROSS JOIN LATERAL (
        SELECT (${now} AT TIME ZONE ${timezone})::date + offset_day.n AS local_day
      ) day
      CROSS JOIN LATERAL (
        SELECT rule.value->>'start' AS start_label, rule.value->>'end' AS end_label,
          CASE WHEN rule.value->>'start' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
            THEN (rule.value->>'start')::time END AS start_time,
          CASE WHEN rule.value->>'end' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
            THEN (rule.value->>'end')::time END AS end_time
      ) times
      WHERE times.start_time <> times.end_time
    ) wall
    CROSS JOIN LATERAL (
      SELECT shift_start AT TIME ZONE ${timezone} AS start_at,
        shift_end AT TIME ZONE ${timezone} AS end_at
    ) instants
    WHERE end_at > start_at AND ${now} < end_at
      AND ${now} >= start_at - INTERVAL '${SHIFT_LOGIN_GRACE_MINUTES} minutes'
    ORDER BY (start_at >= ${now}) DESC,
      CASE WHEN start_at >= ${now} THEN start_at END, ordinality
    LIMIT 1
  `;
}

module.exports = { shiftInstant, shiftContains, shiftAccessExpiry, shiftAccessOpen, selectShiftAtCheckIn };
