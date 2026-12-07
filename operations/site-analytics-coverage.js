const { readOnly, STALE_MS } = require("./guard-operational");

const {
    SESSION_SNAPSHOT_JOIN,
    SESSION_SNAPSHOT_FIELDS,
    shiftPunctuality
} = require("./guard-shift-punctuality");

function unionSeconds(intervals) {
    const sorted = intervals
        .filter(([start, end]) =>
            Number.isFinite(start) &&
            Number.isFinite(end) &&
            end > start
        )
        .sort((a, b) => a[0] - b[0]);

    let total = 0;
    let current = null;

    for (const [start, end] of sorted) {
        if (!current) {
            current = [start, end];
        } else if (start <= current[1]) {
            current[1] = Math.max(current[1], end);
        } else {
            total += current[1] - current[0];
            current = [start, end];
        }
    }

    if (current) {
        total += current[1] - current[0];
    }

    return total / 1000;
}
const { analyticsRoute, analyticsError } = require("./site-analytics-access");

async function loadSiteAnalyticsCoverage(pool, companyId, siteId, days) {
  const data = await readOnly(pool, async client => {
      const selected = await client.query(`
          SELECT
              s.id,
              s.name,
              COALESCE(
                  NULLIF(c.timezone, ''),
                  'Europe/Athens'
              ) AS timezone,
              (
                  (
                      (NOW() AT TIME ZONE
                          COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens')
                      )::date - ($3::int - 1)
                  )::timestamp AT TIME ZONE
                  COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens')
              ) AS period_start,
              NOW() AS period_end
          FROM sites s
          JOIN companies c ON c.id = s.company_id
          WHERE s.company_id = $1
            AND s.id = $2
            AND s.status = 'active'
      `, [companyId, siteId, days]);

      const site = selected.rows[0];

      if (!site) return null;

      const runtime = await client.query(`
          SELECT
              last_success_at,
              last_failure_at,
              work_backlog,
              clock_timestamp() AS checked_now
          FROM guard_operational_runtime
          WHERE singleton = true
      `);

      const currentDuty = await client.query(`
          SELECT COUNT(DISTINCT h.guard_id)::int AS total
          FROM guard_operational_history h
          WHERE h.company_id = $1
            AND h.site_id = $2
            AND h.reason_code = 'DUTY_SESSION'
            AND h.source_type = 'session'
            AND h.ended_at IS NULL
            AND guard_ops_owner_valid(
                h.company_id,
                h.guard_id,
                h.site_id,
                h.session_id,
                h.source_type,
                h.incident_id
            )
      `, [companyId, siteId]);

      const history = await client.query(`
          WITH candidates AS MATERIALIZED (
              SELECT DISTINCT ON (h.session_id)
                  h.*
              FROM guard_operational_history h
              WHERE h.company_id = $1
                AND h.site_id = $2
                AND h.source_type = 'session'
                AND h.reason_code = 'DUTY_SESSION'
                AND h.session_id IS NOT NULL
                AND h.ended_at IS NOT NULL
                AND h.source_started_at <= $4::timestamptz
                AND (
                    h.source_ended_at >= $3::timestamptz
                    OR h.source_started_at >= $3::timestamptz
                )
              ORDER BY h.session_id, h.id
              LIMIT 2001
          )
          SELECT
              h.session_id,
              h.site_id,
              h.source_started_at,
              h.source_ended_at,
              h.source_end_basis,
              h.resolution_reason,
              h.ended_at,
              ${SESSION_SNAPSHOT_FIELDS}
          FROM candidates h
          ${SESSION_SNAPSHOT_JOIN}
      `, [
          companyId,
          siteId,
          site.period_start,
          site.period_end
      ]);

      return {
          site,
          runtime: runtime.rows[0],
          onDuty: currentDuty.rows[0].total,
          sessions: history.rows
      };
  }, true);

  if (!data) {
      throw analyticsError(404, "SITE_NOT_FOUND");
  }

  if (data.sessions.length > 2000) {
      throw analyticsError(413, "ANALYTICS_RANGE_TOO_LARGE");
  }

  const periodStart = new Date(
      data.site.period_start
  ).getTime();

  const periodEnd = new Date(
      data.site.period_end
  ).getTime();

  const scheduledIntervals = [];
  const coveredIntervals = [];

  let verifiedSessions = 0;
  let unknownSessions = 0;

  for (const row of data.sessions) {
      const shift = shiftPunctuality(row);

      if (
          shift.schedule_status !== "recorded_session_schedule" ||
          !shift.actual_start ||
          !shift.actual_end ||
          row.source_end_basis !== "session_logout" ||
          row.resolution_reason !== "session_ended"
      ) {
          unknownSessions++;
          continue;
      }

      const scheduledStart = Date.parse(shift.scheduled_start);
      const scheduledEnd = Date.parse(shift.scheduled_end);
      const actualStart = Date.parse(shift.actual_start);
      const actualEnd = Date.parse(shift.actual_end);

      if (
          ![
              scheduledStart,
              scheduledEnd,
              actualStart,
              actualEnd
          ].every(Number.isFinite) ||
          scheduledEnd <= scheduledStart ||
          actualEnd < actualStart
      ) {
          unknownSessions++;
          continue;
      }

      const start = Math.max(scheduledStart, periodStart);
      const end = Math.min(scheduledEnd, periodEnd);

      if (end <= start) continue;

      scheduledIntervals.push([start, end]);

      const coveredStart = Math.max(start, actualStart);
      const coveredEnd = Math.min(end, actualEnd);

      if (coveredEnd > coveredStart) {
          coveredIntervals.push([
              coveredStart,
              coveredEnd
          ]);
      }

      verifiedSessions++;
  }

  const scheduledSeconds = unionSeconds(scheduledIntervals);
  const coveredSeconds = unionSeconds(coveredIntervals);

  const runtime = data.runtime;

  const fresh = Boolean(
      runtime &&
      !runtime.work_backlog &&
      runtime.last_success_at &&
      new Date(runtime.checked_now) -
          new Date(runtime.last_success_at) <= STALE_MS &&
      (
          !runtime.last_failure_at ||
          new Date(runtime.last_failure_at) <=
          new Date(runtime.last_success_at)
      )
  );

  return {
      status: "ok",
      site_id: data.site.id,
      site_name: data.site.name,
      timezone: data.site.timezone,
      days,
      current_duty_status: fresh ? "fresh" : "unknown",
      guards_on_duty: fresh ? data.onDuty : null,
      verified_sessions: verifiedSessions,
      unknown_sessions: unknownSessions,
      recorded_schedule_minutes:
          Math.round(scheduledSeconds / 60),
      verified_covered_minutes:
          Math.round(coveredSeconds / 60),
      unverified_minutes:
          Math.round(
              Math.max(
                  0,
                  scheduledSeconds - coveredSeconds
              ) / 60
          ),
      verified_coverage_percent: scheduledSeconds > 0
          ? Math.round(
              coveredSeconds / scheduledSeconds * 1000
          ) / 10
          : null,
      coverage_scope: "verified_recorded_session_windows",
      completeness: "not_guaranteed",
      updated_at: new Date().toISOString()
  };
}

function registerSiteAnalyticsCoverageRoutes({app, pool, requireAuth}) {
  app.get("/analytics/sites/:siteId/coverage", requireAuth, analyticsRoute(pool, loadSiteAnalyticsCoverage, false));
}

module.exports = { registerSiteAnalyticsCoverageRoutes,
    unionSeconds, loadSiteAnalyticsCoverage };
