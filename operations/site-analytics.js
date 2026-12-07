const { readOnly } = require("./guard-operational");
const { analyticsRoute, analyticsError } = require("./site-analytics-access");

const { INCIDENT_DATE } = require("./site-analytics-incidents");

async function loadSiteAnalyticsOverview(pool, companyId, siteId = null, days = 30) {
  const result = await readOnly(pool, client =>
    client.query(`
      SELECT
        s.id AS site_id,
        s.name AS site_name,
        s.site_code,
        s.required_shifts,
        (
          SELECT COUNT(*)::int FROM incidents i
          WHERE i.site_id=s.id AND i.company_id=s.company_id
            AND ${INCIDENT_DATE("i","COALESCE(NULLIF(c.timezone,''),'Europe/Athens')")}
              BETWEEN (NOW() AT TIME ZONE COALESCE(NULLIF(c.timezone,''),'Europe/Athens'))::date-($3::int-1)
              AND (NOW() AT TIME ZONE COALESCE(NULLIF(c.timezone,''),'Europe/Athens'))::date
            AND (guard_ops_source_time('incident','trigger_time',to_jsonb(i)->>'trigger_time',i.id::text) IS NULL
                 OR guard_ops_source_time('incident','trigger_time',to_jsonb(i)->>'trigger_time',i.id::text)<=NOW())
        ) AS total_incidents,

        (
          SELECT COUNT(*)::int
          FROM guards g
          WHERE g.site_id = s.id
            AND g.active = true
            AND g.access_mode = 'standard'
        ) AS assigned_guards,

        (
          SELECT COUNT(*)::int
          FROM incidents i
          WHERE i.site_id = s.id
            AND i.company_id = s.company_id
            AND i.status = 'active'
        ) AS active_incidents,

        (
          SELECT COUNT(*)::int
          FROM incidents i
          WHERE i.site_id = s.id
            AND i.company_id = s.company_id
            AND i.status = 'in_progress'
        ) AS incidents_in_progress

      FROM sites s JOIN companies c ON c.id=s.company_id
      WHERE s.company_id = $1
        AND s.status = 'active'
        AND ($2::integer IS NULL OR s.id = $2)

      ORDER BY s.name, s.id
      LIMIT 201
    `, [companyId, siteId ?? null, days])
  );

  if (result.rows.length > 200) {
    throw analyticsError(413, "SITE_ANALYTICS_LIMIT_EXCEEDED");
  }

  return {
    status: "ok",
    updated_at: new Date().toISOString(),
    days,
    total_sites: result.rows.length,
    sites: result.rows
  };
}

function registerSiteAnalyticsRoutes({app, pool, requireAuth}) {
  app.get("/analytics/sites", requireAuth, analyticsRoute(pool, loadSiteAnalyticsOverview, true));
}

module.exports = { registerSiteAnalyticsRoutes, loadSiteAnalyticsOverview };
