const { readOnly } = require("./guard-operational");
const { analyticsRoute, analyticsError } = require("./site-analytics-access");

async function loadSiteAnalyticsOverview(pool, companyId, siteId = null) {
  const result = await readOnly(pool, client =>
    client.query(`
      SELECT
        s.id AS site_id,
        s.name AS site_name,
        s.site_code,
        s.required_shifts,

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

      FROM sites s
      WHERE s.company_id = $1
        AND s.status = 'active'
        AND ($2::integer IS NULL OR s.id = $2)

      ORDER BY s.name, s.id
      LIMIT 201
    `, [companyId, siteId])
  );

  if (result.rows.length > 200) {
    throw analyticsError(413, "SITE_ANALYTICS_LIMIT_EXCEEDED");
  }

  return {
    status: "ok",
    updated_at: new Date().toISOString(),
    total_sites: result.rows.length,
    sites: result.rows
  };
}

function registerSiteAnalyticsRoutes({app, pool, requireAuth}) {
  app.get("/analytics/sites", requireAuth, analyticsRoute(pool, loadSiteAnalyticsOverview, true));
}

module.exports = { registerSiteAnalyticsRoutes, loadSiteAnalyticsOverview };
