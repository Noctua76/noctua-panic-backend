const { UNAVAILABLE } = require("../geocoding/reverse");
const MAX_POSTGRES_INTEGER = 2_147_483_647;

const FIND_SCAN = `
  SELECT scan.latitude, scan.longitude
  FROM patrol_logs scan
  JOIN sites site ON site.id = scan.site_id
  WHERE scan.id = $1 AND scan.site_id = $2 AND site.company_id = $3
    AND scan.patrol_time IS NOT NULL
`;

function parseId(value) {
  const parsed = Number(value);
  return /^\d+$/.test(String(value)) && parsed > 0 && parsed <= MAX_POSTGRES_INTEGER ? parsed : null;
}

function createPatrolScanLocationHandler({ pool, geocoder }) {
  return async (req, res) => {
    const scanId = parseId(req.params.scanId);
    const siteId = parseId(req.params.siteId);
    const companyId = parseId(req.auth?.effective_company_id);
    if (!companyId) return res.status(403).json({ status: "error" });
    if (!scanId || !siteId) return res.status(404).json({ status: "error" });

    let scan;
    try {
      ({ rows: [scan] } = await pool.query(FIND_SCAN, [scanId, siteId, companyId]));
    } catch {
      return res.status(500).json({ status: "error" });
    }
    if (!scan) return res.status(404).json({ status: "error" });

    const location = await geocoder.patrol(scan.latitude, scan.longitude, companyId).catch(() => UNAVAILABLE);
    return res.json({ status: "ok", location });
  };
}

module.exports = { createPatrolScanLocationHandler };
