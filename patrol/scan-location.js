const UNAVAILABLE = Object.freeze({ kind: "unavailable", label: null });
const MAX_POSTGRES_INTEGER = 2_147_483_647;
const CACHE_LIMIT = 512;
const CACHE_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_MS = 60 * 60 * 1000;
const GEOAPIFY_REVERSE_URL = "https://api-eu.geoapify.com/v1/geocode/reverse";
const MAX_ADDRESS_DISTANCE_METERS = 75;
const MAX_UNSCORED_ADDRESS_DISTANCE_METERS = 25;
const MIN_ADDRESS_CONFIDENCE = 0.8;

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
  return typeof value === "string" ? value.trim().slice(0, 512) : "";
}

function dataSource(source) {
  const name = text(source?.sourcename).toLowerCase();
  if (name === "openstreetmap") {
    return { label: "© OpenStreetMap contributors", url: "https://www.openstreetmap.org/copyright" };
  }
  const label = text(source?.attribution) || text(source?.sourcename);
  if (!label) return { label: "Geoapify data sources", url: "https://www.geoapify.com/what-is-openstreetmap-and-how-it-is-better-than-google-maps/" };
  try {
    const url = new URL(text(source?.url));
    if (url.protocol === "https:" && !url.username && !url.password && !url.search) return { label, url: url.href };
  } catch { /* An attribution can be published as plain text. */ }
  return { label, url: name === "openaddresses" ? "https://openaddresses.io/" : null };
}

function formatLocation(result) {
  if (!result) return UNAVAILABLE;
  const formatted = text(result.formatted);
  const { distance, result_type: resultType } = result;
  const confidence = result.rank?.confidence;
  const precise = confidence == null
    ? distance <= MAX_UNSCORED_ADDRESS_DISTANCE_METERS
    : Number.isFinite(confidence) && confidence >= MIN_ADDRESS_CONFIDENCE && confidence <= 1;
  if (formatted && text(result.housenumber) &&
      ["building", "amenity"].includes(resultType) &&
      Number.isFinite(distance) && distance >= 0 && distance <= MAX_ADDRESS_DISTANCE_METERS &&
      precise) {
    return { kind: "address", label: formatted, source: dataSource(result.datasource) };
  }
  const area = ["suburb", "neighbourhood", "quarter", "district", "borough",
    "municipality", "city", "town", "village", "hamlet", "locality"]
    .map(key => text(result[key])).find(Boolean);
  return area ? { kind: "area", label: area, source: dataSource(result.datasource) } : UNAVAILABLE;
}

function createPatrolScanLocation({ pool, enabled = false, apiKey, fetchImpl = globalThis.fetch, now = Date.now }) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  const available = enabled === true && key.length > 0;
  const cache = new Map();
  const pending = new Map();

  async function lookup(scan, companyId) {
    const lat = coordinate(scan.latitude, 90);
    const lon = coordinate(scan.longitude, 180);
    if (lat === null || lon === null) return UNAVAILABLE;

    const cacheKey = JSON.stringify([companyId, Number(lat), Number(lon)]);
    const entry = cache.get(cacheKey);
    if (entry?.expires > now()) return entry.location;
    cache.delete(cacheKey);
    if (pending.has(cacheKey)) return pending.get(cacheKey);

    async function requestLocation() {
      try {
        const url = new URL(GEOAPIFY_REVERSE_URL);
        url.search = new URLSearchParams({
          lat, lon, format: "json", limit: "1", apiKey: key,
        });
        const response = await fetchImpl(url, {
          headers: {
            Accept: "application/json",
            "User-Agent": "AegisLinkSecurityOperations/1.0 (+https://aegislink.noctuacore.ai/)",
          },
          redirect: "error", signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) return UNAVAILABLE;
        const data = await response.json();
        if (!Array.isArray(data?.results)) return UNAVAILABLE;
        const location = formatLocation(data.results[0]);
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
        cache.set(cacheKey, { location, expires: now() + (location.label ? CACHE_MS : NEGATIVE_CACHE_MS) });
        return location;
      } catch {
        return UNAVAILABLE;
      }
    }

    const request = requestLocation().finally(() => pending.delete(cacheKey));
    pending.set(cacheKey, request);
    return request;
  }

  async function handle(req, res) {
    if (!available) return res.status(404).json({ status: "disabled" });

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

    const location = await lookup(scan, companyId);
    return res.json({ status: "ok", location });
  }

  return { enabled: available, handle };
}

module.exports = { createPatrolScanLocation };
