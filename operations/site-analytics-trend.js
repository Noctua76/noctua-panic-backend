const { readOnly } = require("./guard-operational");
const { INCIDENT_DATE } = require("./site-analytics-incidents");
const { analyticsRoute, analyticsError } = require("./site-analytics-access");

async function loadSiteAnalyticsTrend(pool, companyId, siteId, days) {
  const result = await readOnly(pool, client =>
      client.query(`
          WITH selected_site AS (
              SELECT
                  s.id,
                  s.name,
                  s.company_id,
                  COALESCE(
                      NULLIF(c.timezone, ''),
                      'Europe/Athens'
                  ) AS tz
              FROM sites s
              JOIN companies c ON c.id = s.company_id
              WHERE s.company_id = $1
                AND s.id = $2
                AND s.status = 'active'
          ),
          bounds AS (
              SELECT *,
                  (NOW() AT TIME ZONE tz)::date AS today
              FROM selected_site
          ),
          assessment_rows AS (
              SELECT (h.started_at AT TIME ZONE b.tz)::date AS day, h.reason_code, h.severity
              FROM guard_operational_history h
              JOIN bounds b
                ON b.id = h.site_id
               AND b.company_id = h.company_id
              WHERE h.started_at >=
                  ((b.today - ($3::int - 1))::timestamp
                  AT TIME ZONE b.tz)
                AND h.started_at <= NOW()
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
          ),
          daily AS (
              SELECT day, COUNT(*) FILTER (WHERE severity='critical')::int AS critical,
                  COUNT(*) FILTER (WHERE severity='attention')::int AS attention,
                  COUNT(*) FILTER (WHERE reason_code='DUTY_SESSION')::int AS duty_sessions
              FROM assessment_rows GROUP BY day
          ),
          attention_reasons AS (
              SELECT day, jsonb_object_agg(reason_code,total) AS breakdown
              FROM (SELECT day, reason_code, COUNT(*)::int AS total FROM assessment_rows
                    WHERE severity='attention' GROUP BY day, reason_code) counts GROUP BY day
          )
          , panic_daily AS (
              SELECT ${INCIDENT_DATE("i","b.tz")} AS day,COUNT(*)::int AS total
              FROM incidents i JOIN bounds b ON b.id=i.site_id AND b.company_id=i.company_id
              WHERE i.trigger_time >= (b.today-($3::int+1))::timestamp
                AND (guard_ops_source_time('incident','trigger_time',to_jsonb(i)->>'trigger_time',i.id::text) IS NULL
                 OR guard_ops_source_time('incident','trigger_time',to_jsonb(i)->>'trigger_time',i.id::text)<=NOW())
              GROUP BY 1
          )
          SELECT
              b.id AS site_id,
              b.name AS site_name,
              b.tz AS timezone,
              TO_CHAR(d.day, 'YYYY-MM-DD') AS date,
              COALESCE(panic.total,0) AS panic_incidents,
              CASE WHEN r.activated_at IS NULL OR d.day::date < (r.activated_at AT TIME ZONE b.tz)::date
                THEN NULL ELSE COALESCE(ar.breakdown,'{}'::jsonb) END AS attention_breakdown,
              CASE
                  WHEN r.activated_at IS NULL
                    OR d.day::date <
                       (r.activated_at AT TIME ZONE b.tz)::date
                  THEN NULL
                  ELSE COALESCE(a.critical, 0)
              END AS critical,
              CASE
                  WHEN r.activated_at IS NULL
                    OR d.day::date <
                       (r.activated_at AT TIME ZONE b.tz)::date
                  THEN NULL
                  ELSE COALESCE(a.attention, 0)
              END AS attention,
              CASE
                  WHEN r.activated_at IS NULL
                    OR d.day::date <
                       (r.activated_at AT TIME ZONE b.tz)::date
                  THEN NULL
                  ELSE COALESCE(a.duty_sessions, 0)
              END AS duty_sessions,
              CASE
                  WHEN r.activated_at IS NULL
                    OR d.day::date <
                       (r.activated_at AT TIME ZONE b.tz)::date
                  THEN 'unavailable'
                  WHEN d.day::date = b.today
                    OR d.day::date =
                       (r.activated_at AT TIME ZONE b.tz)::date
                  THEN 'partial_day'
                  ELSE 'recorded_history'
              END AS data_status
          FROM bounds b
          CROSS JOIN LATERAL generate_series(
              (b.today - ($3::int - 1))::timestamp,
              b.today::timestamp,
              INTERVAL '1 day'
          ) AS d(day)
          LEFT JOIN daily a ON a.day = d.day::date
          LEFT JOIN attention_reasons ar ON ar.day = d.day::date
          LEFT JOIN panic_daily panic ON panic.day=d.day::date
          LEFT JOIN guard_operational_runtime r
            ON r.singleton = true
          ORDER BY d.day
      `, [companyId, siteId, days])
  );

  if (!result.rows.length) {
      throw analyticsError(404, "SITE_NOT_FOUND");
  }

  const first = result.rows[0];

  return {
      status: "ok",
      site_id: first.site_id,
      site_name: first.site_name,
      timezone: first.timezone,
      days,
      updated_at: new Date().toISOString(),
      metric_basis: "recorded_assessment_starts",
      completeness: "not_guaranteed",
      points: result.rows.map(row => ({
          date: row.date,
          panic_incidents: row.panic_incidents,
          critical: row.critical,
          attention: row.attention,
          attention_breakdown: row.attention_breakdown,
          duty_sessions: row.duty_sessions,
          data_status: row.data_status
      }))
  };
}

function registerSiteAnalyticsTrendRoutes({app, pool, requireAuth}) {
  app.get("/analytics/sites/:siteId/trend", requireAuth, analyticsRoute(pool, loadSiteAnalyticsTrend, false));
}

module.exports = { registerSiteAnalyticsTrendRoutes, loadSiteAnalyticsTrend };
