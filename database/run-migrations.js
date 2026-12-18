const fs = require("fs");
const path = require("path");

const MIGRATIONS = [
  "2026-09-14-operational-security.sql",
  "2026-09-15-unified-alert-dispatch.sql",
  "2026-09-16-alert-delivery-status.sql",
  "2026-09-17-random-daily-patrols.sql",
  "2026-09-18-same-day-random-activation.sql",
  "2026-09-20-shift-reports.sql",
  "2026-09-21-guard-password-lifecycle.sql",
  "2026-09-22-dashboard-rbac.sql",
  "2026-09-23-dashboard-rbac-corrections.sql",
  "2026-09-24-dashboard-password-reset-sessions.sql",
  "2026-09-25-temporary-preview-rbac.sql",
  "2026-09-26-company-status-lifecycle.sql",
  "2026-09-27-company-inactive-intervals.sql",
  "2026-09-28-guard-location-geocoding.sql",
  "2026-09-29-system-owner-tenant-context.sql",
  "2026-09-30-system-owner-mutation-audit.sql",
  "2026-10-01-operational-site-id.sql",
  "2026-10-02-private-site-sop.sql",
  "2026-11-25-incident-questionnaires.sql",
  "2026-12-05-guard-operational-intelligence.sql",
  "2026-12-07-site-analytics-requirements.sql",
  "2026-12-11-tenant-email-notifications.sql",
  "2026-12-11-archived-site-operational-boundary.sql",
  "2026-12-13-shift-report-video.sql",
  "2026-12-14-nyra-video-lifecycle.sql",
  "2026-12-15-video-audio-resilience.sql",
  "2026-12-16-shift-video-general-availability.sql",
  "2026-12-16-guards-operations-review.sql",
  "2026-12-18-guard-session-shift-instants.sql",
  "2026-12-18-guard-attendance-instants.sql",
];

async function runMigrations(pool) {
  const client = await pool.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name VARCHAR(180) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    for (const migrationName of MIGRATIONS) {
      await client.query("BEGIN");

      try {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtext($1))",
          [`aegis-link:${migrationName}`]
        );

        const existing = await client.query(
          "SELECT 1 FROM schema_migrations WHERE name = $1",
          [migrationName]
        );

        if (existing.rows.length === 0) {
          const migrationSql = fs.readFileSync(
            path.join(__dirname, migrationName),
            "utf8"
          );

          await client.query(migrationSql);
          await client.query(
            "INSERT INTO schema_migrations (name) VALUES ($1)",
            [migrationName]
          );
          console.log(`[MIGRATION] Applied ${migrationName}`);
        }

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    client.release();
  }
}

module.exports = { runMigrations };
