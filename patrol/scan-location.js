const UNAVAILABLE = Object.freeze({ kind: "unavailable", label: null });
const MAX_POSTGRES_INTEGER = 2_147_483_647;
const CACHE_LIMIT = 512;
const CACHE_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_MS = 60 * 60 * 1000;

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

function component(address, key) {
  const value = address?.[key];
  return typeof value === "string" ? value.trim().slice(0, 256) : "";
}

function formatLocation(address) {
  const first = keys => keys.map(key => component(address, key)).find(Boolean);
  const municipality = first(["city", "town", "village", "municipality"]);
  const area = first(["suburb", "neighbourhood", "quarter", "city_district", "borough"]) || municipality ||
    first(["hamlet", "locality"]);
  if (!area) return UNAVAILABLE;

  const road = first(["road", "pedestrian", "residential", "street", "footway", "path"]);
  const number = component(address, "house_number");
  if (!road || !number) return { kind: "area", label: area };

  const postalLocality = [component(address, "postcode"), municipality || area].filter(Boolean).join(" ");
  const label = [`${road} ${number}`, postalLocality, component(address, "country")].filter(Boolean).join(", ");
  return { kind: "address", label };
}

function configuredEndpoint(value) {
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, "");
    // The existing Guard and Panic public requests are not coordinated with this feature.
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        hostname === "openstreetmap.org" || hostname.endsWith(".openstreetmap.org")) return null;
    return url;
  } catch {
    return null;
  }
}

function createPatrolScanLocation({ pool, reverseEndpoint, fetchImpl = globalThis.fetch, now = Date.now }) {
  const endpoint = configuredEndpoint(reverseEndpoint);
  const cache = new Map();
  const pending = new Map();

  async function lookup(scan, companyId) {
    const lat = coordinate(scan.latitude, 90);
    const lon = coordinate(scan.longitude, 180);
    if (lat === null || lon === null) return UNAVAILABLE;

    const key = JSON.stringify([companyId, Number(lat), Number(lon)]);
    const entry = cache.get(key);
    if (entry?.expires > now()) return entry.location;
    cache.delete(key);
    if (pending.has(key)) return pending.get(key);

    async function requestLocation() {
      try {
        const url = new URL(endpoint);
        url.search = new URLSearchParams({
          format: "jsonv2", lat, lon, zoom: "18", addressdetails: "1", "accept-language": "el,en",
        });
        const response = await fetchImpl(url, {
          headers: {
            Accept: "application/json",
            "User-Agent": "AegisLinkSecurityOperations/1.0 (+https://aegislink.noctuacore.ai/)",
          },
          redirect: "error", signal: AbortSignal.timeout(8000),
        });
        if (!response.ok && response.status !== 404) return UNAVAILABLE;

        const location = response.ok ? formatLocation((await response.json())?.address) : UNAVAILABLE;
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
        cache.set(key, { location, expires: now() + (location.label ? CACHE_MS : NEGATIVE_CACHE_MS) });
        return location;
      } catch {
        return UNAVAILABLE;
      }
    }

    const request = requestLocation().finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }

  async function handle(req, res) {
    if (!endpoint) return res.status(404).json({ status: "disabled" });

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

  return { enabled: Boolean(endpoint), handle };
}

module.exports = { createPatrolScanLocation };
