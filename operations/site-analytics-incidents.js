const { readOnly } = require("./guard-operational");
const { analyticsRoute, analyticsError } = require("./site-analytics-access");

async function loadSiteAnalyticsIncidents(pool, companyId, siteId, days) {
  const data = await readOnly(pool, async client => {
      const selected = await client.query(`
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

      const site = selected.rows[0];

      if (!site) return null;

      const result = await client.query(`
          WITH bounds AS (
              SELECT (
                  (
                      (NOW() AT TIME ZONE $4)::date
                      - ($3::int - 1)
                  )::timestamp AT TIME ZONE $4
              ) AS period_start
          )
          SELECT
              h.incident_id,
              h.source_started_at,
              h.source_ended_at,
              h.source_end_basis,
              h.resolution_reason,
              h.acknowledged_at
          FROM guard_operational_history h
          CROSS JOIN bounds b
          WHERE h.company_id = $1
            AND h.site_id = $2
            AND h.source_type = 'incident'
            AND h.reason_code = 'PANIC_OPEN'
            AND h.incident_id IS NOT NULL
            AND (
                (
                    h.source_started_at >= b.period_start
                    AND h.source_started_at <= NOW()
                )
                OR (
                    h.source_started_at IS NULL
                    AND h.started_at >= b.period_start
                    AND h.started_at <= NOW()
                )
            )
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
          ORDER BY h.id
          LIMIT 5001
      `, [companyId, siteId, days, site.timezone]);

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

  const incidents = new Map();

  const instant = value => {
      if (!value) return null;
      const time = new Date(value).getTime();
      return Number.isFinite(time) ? time : null;
  };

  for (const row of data.rows) {
      const id = String(row.incident_id);

      if (!incidents.has(id)) {
          incidents.set(id, {
              starts: new Set(),
              ends: new Set(),
              acknowledgements: [],
              resolved: false
          });
      }

      const incident = incidents.get(id);

      const start = instant(row.source_started_at);
      const end = instant(row.source_ended_at);
      const acknowledged = instant(row.acknowledged_at);

      if (start !== null) {
          incident.starts.add(start);
      }

      if (acknowledged !== null) {
          incident.acknowledgements.push(acknowledged);
      }

      if (row.resolution_reason === "incident_resolved") {
          incident.resolved = true;

          if (
              row.source_end_basis === "incident_resolution" &&
              end !== null
          ) {
              incident.ends.add(end);
          }
      }
  }

  let recorded = 0;
  let acknowledged = 0;
  let resolved = 0;
  let unknownTrigger = 0;
  let unknownResolutionTime = 0;

  const acknowledgementDurations = [];
  const resolutionDurations = [];

  for (const incident of incidents.values()) {
      if (incident.starts.size !== 1) {
          unknownTrigger++;
          continue;
      }

      recorded++;

      const started = [...incident.starts][0];

      if (incident.acknowledgements.length > 0) {
          acknowledged++;

          const valid = incident.acknowledgements
              .filter(time => time >= started);

          if (valid.length > 0) {
              acknowledgementDurations.push(
                  (Math.min(...valid) - started) / 60000
              );
          }
      }

      if (incident.resolved) {
          resolved++;

          if (incident.ends.size === 1) {
              const ended = [...incident.ends][0];

              if (ended >= started) {
                  resolutionDurations.push(
                      (ended - started) / 60000
                  );
              } else {
                  unknownResolutionTime++;
              }
          } else {
              unknownResolutionTime++;
          }
      }
  }

  const average = values =>
      values.length > 0
          ? Math.round(
              values.reduce((sum, value) => sum + value, 0)
              / values.length * 10
          ) / 10
          : null;

  return {
      status: "ok",
      site_id: data.site.id,
      site_name: data.site.name,
      timezone: data.site.timezone,
      days,
      recorded_incidents: recorded,
      acknowledged_incidents: acknowledged,
      resolved_incidents: resolved,
      unknown_trigger_time: unknownTrigger,
      unknown_resolution_time: unknownResolutionTime,
      acknowledgement_samples:
          acknowledgementDurations.length,
      resolution_samples:
          resolutionDurations.length,
      average_acknowledgement_minutes:
          average(acknowledgementDurations),
      average_resolution_minutes:
          average(resolutionDurations),
      acknowledgement_percent: recorded > 0
          ? Math.round(acknowledged / recorded * 1000) / 10
          : null,
      resolution_percent: recorded > 0
          ? Math.round(resolved / recorded * 1000) / 10
          : null,
      metric_basis: "recorded_linked_panic_incidents",
      completeness: "not_guaranteed",
      updated_at: new Date().toISOString()
  };
}

function registerSiteAnalyticsIncidentRoutes({app, pool, requireAuth}) {
  app.get("/analytics/sites/:siteId/incidents", requireAuth, analyticsRoute(pool, loadSiteAnalyticsIncidents, false));
}

module.exports = { registerSiteAnalyticsIncidentRoutes, loadSiteAnalyticsIncidents };
