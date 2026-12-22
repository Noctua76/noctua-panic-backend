const BATCH_SIZE = 200;

async function advanceDueIncidents(client) {
  // Compare in the backend connection's default timezone, as the previous
  // monitoring request did for the stored timestamp without time zone.
  const result = await client.query(`
    WITH due AS MATERIALIZED (
      SELECT i.id
      FROM incidents i JOIN sites s ON s.id = i.site_id
      WHERE i.status = 'active' AND i.auto_reset_time <= statement_timestamp()
        AND s.status <> 'archived' AND (i.company_id = s.company_id OR i.company_id IS NULL)
      ORDER BY i.auto_reset_time, i.id
      LIMIT $1
      FOR UPDATE OF i SKIP LOCKED FOR SHARE OF s SKIP LOCKED
    )
    UPDATE incidents i SET status = 'in_progress'
    FROM due WHERE i.id = due.id AND i.status = 'active'
  `, [BATCH_SIZE]);
  return result.rowCount;
}

module.exports = { advanceDueIncidents, INCIDENT_TRANSITION_BATCH_SIZE: BATCH_SIZE };
