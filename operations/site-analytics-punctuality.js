const { readOnly } = require("./guard-operational");

const {
    SESSION_SNAPSHOT_JOIN,
    SESSION_SNAPSHOT_FIELDS,
    SHIFT_LOGIN_GRACE_MINUTES,
    shiftPunctuality
} = require("./guard-shift-punctuality");
const { analyticsRoute, analyticsError } = require("./site-analytics-access");

async function loadSiteAnalyticsPunctuality(pool, companyId, siteId, days, {includeEvidence=false}={}) {
  const data = await readOnly(pool, async client => {
      const siteResult = await client.query(`
          SELECT
              s.id,
              s.name,
              COALESCE(
                  NULLIF(c.timezone, ''),
                  'Europe/Athens'
              ) AS timezone
          FROM sites s
          JOIN companies c ON c.id = s.company_id
          WHERE s.company_id = $1
            AND s.id = $2
            AND s.status = 'active'
      `, [companyId, siteId]);

      const site = siteResult.rows[0];

      if (!site) return null;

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
                AND h.source_started_at >= (
                    (
                        (NOW() AT TIME ZONE $4)::date
                        - ($3::int - 1)
                    )::timestamp AT TIME ZONE $4
                )
                AND h.source_started_at <= NOW()
                AND (
                    h.ended_at IS NOT NULL
                    OR guard_ops_owner_valid(
                        h.company_id,
                        h.guard_id,
                        h.site_id,
                        h.session_id,
                        h.source_type,
                        h.incident_id
                    )
                )
              ORDER BY h.session_id, h.id
              LIMIT 2001
          )
          SELECT
              h.session_id,
              h.guard_id,
              h.site_id,
              h.source_started_at,
              h.source_ended_at,
              h.ended_at,
              ${SESSION_SNAPSHOT_FIELDS}
          FROM candidates h
          ${SESSION_SNAPSHOT_JOIN}
      `, [companyId, siteId, days, site.timezone]);

      return {
          site,
          rows: history.rows
      };
  }, true);

  if (!data) {
      throw analyticsError(404, "SITE_NOT_FOUND");
  }

  if (data.rows.length > 2000) {
      throw analyticsError(413, "ANALYTICS_RANGE_TOO_LARGE");
  }

  const counts = {
      early: 0,
      on_time: 0,
      within_tolerance: 0,
      late: 0,
      schedule_unknown: 0
  };

  let lateSeconds = 0;
  const lateEvidence = [];
  let continuationCandidates = 0;
  const assessed = data.rows.map(row=>({row,shift:shiftPunctuality(row)}));

  for (const {row,shift} of assessed) {
      // A same-guard re-login following the previous scheduled shift is not
      // evidence that the incoming guard arrived late.
      const actual = Date.parse(shift.actual_start);
      const boundary = Date.parse(shift.scheduled_start);
      if (Number.isFinite(actual) && Number.isFinite(boundary) &&
          assessed.some(({row:prior,shift:previous}) =>
            prior.session_id!==row.session_id && prior.guard_id===row.guard_id &&
            Date.parse(previous.scheduled_end)===boundary &&
            Date.parse(previous.actual_start)<boundary &&
            Date.parse(previous.actual_end)>=boundary &&
            Date.parse(previous.actual_end)<=actual &&
            actual-Date.parse(previous.actual_end)<=15*60000)) {
        continuationCandidates++;
        continue;
      }

      if (
          !Object.prototype.hasOwnProperty.call(
              counts,
              shift.punctuality
          )
      ) {
          counts.schedule_unknown++;
          continue;
      }

      counts[shift.punctuality]++;

      if (shift.punctuality === "late") {
          lateSeconds += shift.deviation_seconds;
      if(includeEvidence)lateEvidence.push({session_id:row.session_id,scheduled_start:shift.scheduled_start,
        recorded_start:shift.actual_start,deviation_minutes:Math.round(shift.deviation_seconds/6)/10});
      }
  }

  const known =
      counts.early +
      counts.on_time +
      counts.within_tolerance +
      counts.late;

  const punctual =
      counts.early +
      counts.on_time +
      counts.within_tolerance;

  return {
      status: "ok",
      site_id: data.site.id,
      site_name: data.site.name,
      timezone: data.site.timezone,
      days,
      total_recorded_sessions: data.rows.length,
      known_schedule_sessions: known,
      ...counts,
      continuation_candidates: continuationCandidates,
      tolerance_minutes: SHIFT_LOGIN_GRACE_MINUTES,
      punctuality_percent: known > 0
          ? Math.round(punctual / known * 1000) / 10
          : null,
      average_late_minutes: counts.late > 0
          ? Math.round(
              lateSeconds / counts.late / 60 * 10
          ) / 10
          : null,
      ...(includeEvidence?{late_evidence:lateEvidence}:{}),
      completeness: "not_guaranteed",
      metric_basis: "recorded_dated_guard_sessions",
      updated_at: new Date().toISOString()
  };
}

function registerSiteAnalyticsPunctualityRoutes({app, pool, requireAuth}) {
  app.get("/analytics/sites/:siteId/punctuality", requireAuth, analyticsRoute(pool, loadSiteAnalyticsPunctuality, false));
}

module.exports = { registerSiteAnalyticsPunctualityRoutes, loadSiteAnalyticsPunctuality };
