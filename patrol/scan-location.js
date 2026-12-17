const UNAVAILABLE = Object.freeze({ kind: "unavailable", label: null });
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

function coordinate(value, limit) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const text = String(value).trim();
  return /^-?\d+(?:\.\d+)?$/.test(text) && Math.abs(Number(text)) <= limit ? text : null;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function formatScanLocation(address) {
  const area = ["suburb", "neighbourhood", "quarter", "city_district", "village", "town", "city", "municipality",
    "hamlet", "locality"].map((key) => text(address?.[key])).find(Boolean);
  if (!area) return UNAVAILABLE;

  const road = ["road", "pedestrian", "residential", "street", "footway"].map((key) => text(address?.[key])).find(Boolean);
  const houseNumber = text(address?.house_number);
  if (!road || !houseNumber) return { kind: "area", label: area };

  const locality = [text(address.postcode), area].filter(Boolean).join(" ");
  return { kind: "address", label: `${road} ${houseNumber}, ${locality}` };
}

function approvedEndpoint(value) {
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password ||
        hostname === "openstreetmap.org" || hostname.endsWith(".openstreetmap.org")) return null;
    return url;
  } catch {
    return null;
  }
}

function createPatrolScanLocationHandler({ pool, reverseEndpoint, fetchImpl = globalThis.fetch }) {
  // The endpoint is configured by the operator for confidential operational GPS.
  // The public OpenStreetMap Foundation service is not a fallback.
  const endpoint = approvedEndpoint(reverseEndpoint);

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

    const latitude = coordinate(scan.latitude, 90);
    const longitude = coordinate(scan.longitude, 180);
    let location = UNAVAILABLE;
    if (latitude !== null && longitude !== null && endpoint) {
      const url = new URL(endpoint);
      for (const [key, value] of Object.entries({
        format: "jsonv2", lat: latitude, lon: longitude, zoom: "19", addressdetails: "1", "accept-language": "el",
      })) url.searchParams.set(key, value);

      try {
        const response = await fetchImpl(url, {
          headers: { Accept: "application/json", "User-Agent": "AegisLinkSecurityOperations/1.0" },
          redirect: "error",
          signal: AbortSignal.timeout(3500),
        });
        if (response.ok) location = formatScanLocation((await response.json())?.address);
      } catch {
        // A provider failure must not block opening the patrol record or log GPS.
      }
    }
    return res.json({ status: "ok", location });
  };
}

module.exports = { createPatrolScanLocationHandler };
