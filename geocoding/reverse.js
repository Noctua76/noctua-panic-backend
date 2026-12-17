const { createHash, randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const USER_AGENT = "AegisLinkSecurityOperations/1.0 (+https://aegislink.noctuacore.ai/)";
const PUBLIC_NOMINATIM_HOST = "nominatim.openstreetmap.org";
const UNAVAILABLE = Object.freeze({ kind: "unavailable", label: null });
const EMPTY_RESULT = Object.freeze({ patrol: UNAVAILABLE, legacy: null });
const REQUEST_TIMEOUT_MS = 8000;
const MAX_ADMISSION_LATENCY_MS = 1500;
const CACHE_HOURS = 24;
const NEGATIVE_CACHE_HOURS = 1;

function coordinate(value, limit) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const text = String(value).trim();
  return /^-?\d+(?:\.\d+)?$/.test(text) && Math.abs(Number(text)) <= limit ? text : null;
}

function component(value) {
  return typeof value === "string" ? value.trim().slice(0, 256) : "";
}

function labels(data) {
  const address = data?.address;
  const area = [
    "suburb", "neighbourhood", "quarter", "city_district", "borough", "village",
    "town", "city", "municipality", "hamlet", "locality",
  ].map(key => component(address?.[key])).find(Boolean);
  const road = ["road", "pedestrian", "residential", "street", "footway", "path"]
    .map(key => component(address?.[key])).find(Boolean);
  const number = component(address?.house_number);
  const legacyStreet = [road, number].filter(Boolean).join(" ");
  const legacy = [legacyStreet, area].filter(Boolean).join(", ") || component(data?.display_name) || null;
  if (!area) return { patrol: UNAVAILABLE, legacy };
  if (!road || !number) return { patrol: { kind: "area", label: area }, legacy };

  const municipality = ["city", "town", "village", "municipality"]
    .map(key => component(address?.[key])).find(Boolean);
  const locality = [component(address?.postcode), municipality || area].filter(Boolean).join(" ");
  const label = [`${road} ${number}`, locality, component(address?.country)].filter(Boolean).join(", ");
  return { patrol: { kind: "address", label }, legacy };
}

function reverseEndpoint(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    const host = url.hostname.replace(/\.$/, "");
    const publicService = host === PUBLIC_NOMINATIM_HOST;
    if (publicService && (url.pathname !== "/reverse" || url.port)) return null;
    if (!publicService && (host === "openstreetmap.org" || host.endsWith(".openstreetmap.org"))) return null;
    url.hostname = host;
    return { url, publicService };
  } catch {
    return null;
  }
}

function cooldownSeconds(response) {
  if (response.status !== 429) return 1;
  const retryAfter = response.headers.get("retry-after");
  if (!retryAfter) return 60;
  const seconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) : (Date.parse(retryAfter) - Date.now()) / 1000;
  return Number.isFinite(seconds) ? Math.min(86400, Math.max(1, Math.ceil(seconds))) : 60;
}

function createReverseGeocoder({ pool, patrolEndpoint, guardEndpoint, fetchImpl = globalThis.fetch }) {
  const patrol = reverseEndpoint(patrolEndpoint);
  const guard = reverseEndpoint(guardEndpoint);
  const pending = new Map();

  async function cached(key) {
    const { rows } = await pool.query(
      "SELECT result FROM reverse_geocode_cache WHERE cache_key = $1 AND expires_at > clock_timestamp()", [key]
    );
    return rows[0]?.result;
  }

  async function request(endpoint, lat, lon, key, interactive) {
    // Admission is shared by every caller and replica. A crash leaves a durable
    // fence longer than the bounded admission latency and HTTP timeout combined.
    for (let attempt = 0; attempt < (interactive ? 7 : 1); attempt++) {
      if (attempt) await delay(350);
      const saved = await cached(key);
      if (saved) return saved;

      const lease = randomUUID();
      const started = performance.now();
      const claim = await pool.query(`
        UPDATE reverse_geocode_gate
        SET lease_id = $1, available_at = clock_timestamp() + INTERVAL '15 seconds'
        WHERE singleton = true AND available_at <= clock_timestamp()
      `, [lease]);
      if (!claim.rowCount) continue;

      let cooldown = 0;
      try {
        const lateHit = await cached(key);
        if (lateHit) return lateHit;
        if (performance.now() - started > MAX_ADMISSION_LATENCY_MS) return EMPTY_RESULT;

        const url = new URL(endpoint.url);
        url.search = new URLSearchParams({
          format: "jsonv2", lat, lon, zoom: "18", addressdetails: "1", "accept-language": "el,en",
        });
        cooldown = 1;
        const response = await fetchImpl(url, {
          headers: { Accept: "application/json", "User-Agent": USER_AGENT },
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        cooldown = cooldownSeconds(response);
        if (!response.ok && response.status !== 404) return EMPTY_RESULT;
        const result = response.ok ? labels(await response.json()) : EMPTY_RESULT;
        const ttl = result.patrol.label || result.legacy ? CACHE_HOURS : NEGATIVE_CACHE_HOURS;
        await pool.query(`
          INSERT INTO reverse_geocode_cache (cache_key, result, expires_at)
          VALUES ($1, $2, clock_timestamp() + $3 * INTERVAL '1 hour')
          ON CONFLICT (cache_key) DO UPDATE SET result = EXCLUDED.result, expires_at = EXCLUDED.expires_at
        `, [key, result, ttl]);
        return result;
      } finally {
        await pool.query(`
          UPDATE reverse_geocode_gate
          SET lease_id = NULL, available_at = clock_timestamp() + $2 * INTERVAL '1 second'
          WHERE singleton = true AND lease_id = $1
        `, [lease, cooldown]);
      }
    }
    return EMPTY_RESULT;
  }

  async function lookup(purpose, latitude, longitude, companyId) {
    const endpoint = purpose === "patrol" ? patrol : guard;
    const lat = coordinate(latitude, 90);
    const lon = coordinate(longitude, 180);
    if (!endpoint || lat === null || lon === null || !/^[1-9]\d*$/.test(String(companyId))) return EMPTY_RESULT;
    const key = createHash("sha256").update(JSON.stringify([
      "v1", endpoint.url.href, String(companyId), Number(lat), Number(lon),
    ])).digest("hex");
    // Public Nominatim is for user-triggered patrol lookups. The automatic GPS
    // and incident paths can reuse a hit, or use a separately configured endpoint.
    try {
      if (endpoint.publicService && purpose !== "patrol") return await cached(key) || EMPTY_RESULT;
      if (!pending.has(key)) {
        const task = request(endpoint, lat, lon, key, purpose === "patrol")
          .catch(() => EMPTY_RESULT).finally(() => pending.delete(key));
        pending.set(key, task);
      }
      return await pending.get(key);
    } catch {
      // Neither coordinates, provider errors nor returned addresses belong in logs.
      return EMPTY_RESULT;
    }
  }

  return {
    patrol: async (latitude, longitude, companyId) => (await lookup("patrol", latitude, longitude, companyId)).patrol,
    guard: async (latitude, longitude, companyId) => (await lookup("guard", latitude, longitude, companyId)).legacy,
    pruneExpired: () => pool.query("DELETE FROM reverse_geocode_cache WHERE expires_at <= clock_timestamp()"),
  };
}

module.exports = { createReverseGeocoder, UNAVAILABLE, USER_AGENT };
