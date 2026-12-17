// Additive aggregate for the existing authenticated site-monitoring response.
// Site ownership is the same tenant boundary used by the existing monitoring query.
async function readOpenIncidentCounts(pool, companyId) {
  if (!/^[1-9]\d*$/.test(String(companyId)) || !Number.isSafeInteger(Number(companyId)) || Number(companyId) <= 0) {
    throw new Error('Effective tenant required');
  }
  const result = await pool.query(`
    SELECT COUNT(*) FILTER (WHERE i.status = 'active') AS active,
           COUNT(*) FILTER (WHERE i.status = 'in_progress') AS in_progress
    FROM incidents i
    INNER JOIN sites s ON s.id = i.site_id
    WHERE s.company_id = $1
      AND (i.company_id = s.company_id OR i.company_id IS NULL)
      AND s.status <> 'archived'
      AND i.status IN ('active', 'in_progress')
  `, [Number(companyId)]);
  const row = result.rows[0];
  const active = Number(row?.active), inProgress = Number(row?.in_progress);
  if (!row || row.active == null || row.in_progress == null ||
      !Number.isSafeInteger(active) || active < 0 || !Number.isSafeInteger(inProgress) || inProgress < 0 ||
      !Number.isSafeInteger(active + inProgress)) throw new Error('Invalid incident aggregate');
  return { active, in_progress: inProgress };
}
module.exports = { readOpenIncidentCounts };
