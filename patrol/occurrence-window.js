const { PATROL_TIMING } = require("./lifecycle");

const scanOpensAt = (scheduled) =>
  `(${scheduled} - INTERVAL '${PATROL_TIMING.scanOpenMinutesBefore} minutes')`;

const scanClosesAt = (scheduled, shiftEnd) =>
  `LEAST(${scheduled} + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes', ${shiftEnd})`;

function occurrenceStatus(now, scheduled, opens, closes) {
  return `CASE
    WHEN ${now} >= ${closes} THEN 'missed'
    WHEN ${now} >= ${scheduled} THEN 'overdue'
    WHEN ${now} >= ${opens} THEN 'due_soon'
    ELSE 'scheduled'
  END`;
}

function matchesPatrolCompletion(log, type, id, wallTime, randomId = id) {
  return `(${log}.patrol_time IS NOT NULL AND (
    (${type} = 'random' AND ${log}.random_occurrence_id = ${randomId})
    OR (${type} <> 'random' AND ${log}.random_occurrence_id IS NULL
      AND ${log}.schedule_id = ${id}
      AND COALESCE(${log}.schedule_type, ${type}) = ${type}
      AND (${type} = 'manual' OR ${log}.scheduled_at = ${wallTime}))
  ))`;
}

module.exports = { scanOpensAt, scanClosesAt, occurrenceStatus, matchesPatrolCompletion };
