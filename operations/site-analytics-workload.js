const { readOnly } = require("./guard-operational");
const { unionSeconds } = require("./site-analytics-coverage");
const { analyticsRoute, analyticsError } = require("./site-analytics-access");

async function loadSiteAnalyticsWorkload(pool, companyId, siteId, days) {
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
                      (
                          NOW() AT TIME ZONE
                          COALESCE(
                              NULLIF(c.timezone, ''),
                              'Europe/Athens'
                          )
                      )::date - ($3::int - 1)
                  )::timestamp AT TIME ZONE
                  COALESCE(
                      NULLIF(c.timezone, ''),
                      'Europe/Athens'
                  )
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

      const result = await client.query(`
          SELECT
              h.session_id,
              h.guard_id,
              h.source_started_at,
              h.source_ended_at,
              h.source_end_basis,
              h.resolution_reason
          FROM guard_operational_history h
          WHERE h.company_id = $1
            AND h.site_id = $2
            AND h.source_type = 'session'
            AND h.reason_code = 'DUTY_SESSION'
            AND h.session_id IS NOT NULL
            AND h.ended_at IS NOT NULL
            AND (
                h.source_ended_at >= $3::timestamptz
                OR h.source_started_at >= $3::timestamptz
                OR (
                    h.source_started_at IS NULL
                    AND h.started_at >= $3::timestamptz
                )
            )
            AND h.started_at <= $4::timestamptz
          ORDER BY h.id
          LIMIT 5001
      `, [
          companyId,
          siteId,
          site.period_start,
          site.period_end
      ]);

      return {
          site,
          rows: result.rows
      };
  }, true);

  if (!data) {
      throw analyticsError(404, "SITE_NOT_FOUND");
  }

  if (data.rows.length > 5000) {
      throw analyticsError(413, "ANALYTICS_RANGE_TOO_LARGE");
  }

  const periodStart = new Date(
      data.site.period_start
  ).getTime();

  const periodEnd = new Date(
      data.site.period_end
  ).getTime();

  const sessions = new Map();

  for (const row of data.rows) {
      const id = String(row.session_id);

      if (!sessions.has(id)) {
          sessions.set(id, {
              guards: new Set(),
              intervals: new Map()
          });
      }

      const session = sessions.get(id);

      session.guards.add(String(row.guard_id));

      if (
          !row.source_started_at ||
          !row.source_ended_at ||
          row.source_end_basis !== "session_logout" ||
          row.resolution_reason !== "session_ended"
      ) {
          continue;
      }

      const start = new Date(
          row.source_started_at
      ).getTime();

      const end = new Date(
          row.source_ended_at
      ).getTime();

      if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          end <= start ||
          end > periodEnd
      ) {
          continue;
      }

      session.intervals.set(
          `${start}:${end}`,
          [start, end]
      );
  }

  const byGuard = new Map();
  const durations = [];

  let unknownSessions = 0;

  for (const session of sessions.values()) {
      if (
          session.guards.size !== 1 ||
          session.intervals.size !== 1
      ) {
          unknownSessions++;
          continue;
      }

      const guardId = [...session.guards][0];

      const [start, end] = [
          ...session.intervals.values()
      ][0];

      const clippedStart = Math.max(start, periodStart);
      const clippedEnd = Math.min(end, periodEnd);

      if (clippedEnd <= clippedStart) continue;

      if (!byGuard.has(guardId)) {
          byGuard.set(guardId, []);
      }

      byGuard.get(guardId).push([
          clippedStart,
          clippedEnd
      ]);

      durations.push((end - start) / 60000);
  }

  let totalSeconds = 0;
  let shortestGap = null;

  for (const intervals of byGuard.values()) {
      totalSeconds += unionSeconds(intervals);

      const sorted = intervals
          .sort((a, b) => a[0] - b[0]);

      let mergedEnd = sorted[0][1];

      for (let i = 1; i < sorted.length; i++) {
          const [start, end] = sorted[i];

          if (start > mergedEnd) {
              const gap = (start - mergedEnd) / 60000;

              shortestGap = shortestGap === null
                  ? gap
                  : Math.min(shortestGap, gap);
          }

          mergedEnd = Math.max(mergedEnd, end);
      }
  }

  const round = value =>
      Math.round(value * 10) / 10;

  return {
      status: "ok",
      site_id: data.site.id,
      site_name: data.site.name,
      timezone: data.site.timezone,
      days,
      verified_sessions: durations.length,
      unknown_sessions: unknownSessions,
      recorded_guards: byGuard.size,
      verified_guard_hours: durations.length > 0
          ? round(totalSeconds / 3600)
          : null,
      average_shift_minutes: durations.length > 0
          ? round(
              durations.reduce(
                  (sum, value) => sum + value,
                  0
              ) / durations.length
          )
          : null,
      longest_shift_minutes: durations.length > 0
          ? round(Math.max(...durations))
          : null,
      shortest_recorded_gap_minutes:
          shortestGap === null
              ? null
              : round(shortestGap),
      fatigue_risk: null,
      stability_score: null,
      workload_status: durations.length > 0
          ? "recorded_data"
          : "insufficient_data",
      metric_basis: "verified_completed_sessions",
      gap_scope: "same_site_recorded_intervals_only",
      completeness: "not_guaranteed",
      updated_at: new Date().toISOString()
  };
}

function registerSiteAnalyticsWorkloadRoutes({app, pool, requireAuth}) {
  app.get("/analytics/sites/:siteId/workload", requireAuth, analyticsRoute(pool, loadSiteAnalyticsWorkload, false));
}

module.exports = { registerSiteAnalyticsWorkloadRoutes, loadSiteAnalyticsWorkload };
