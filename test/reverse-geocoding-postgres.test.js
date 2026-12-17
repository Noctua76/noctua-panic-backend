const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
const { createReverseGeocoder, UNAVAILABLE } = require("../geocoding/reverse");

const publicEndpoint = "https://nominatim.openstreetmap.org/reverse";
const guardEndpoint = "https://synthetic-geocoder.invalid/reverse";
const address = { kind: "address", label: "Synthetic Road 12, Synthetic Town" };
const databaseUrl = process.env.TEST_DATABASE_URL;

test("shared reverse lookup serializes both paths across pools and isolates the temporary cache", {
  skip: !databaseUrl && "TEST_DATABASE_URL required",
}, async t => {
  const schema = "reverse_geo_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connect = () => new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  const firstPool = connect();
  const otherPool = connect();
  t.after(async () => {
    await Promise.all([firstPool.end(), otherPool.end()]);
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await firstPool.query(readFileSync(path.join(__dirname, "../database/2026-12-18-shared-reverse-geocoding.sql"), "utf8"));
  const requests = [];
  let signalGuard;
  const guardStarted = new Promise(resolve => { signalGuard = resolve; });
  const config = {
    patrolEndpoint: publicEndpoint,
    guardEndpoint,
    fetchImpl: async url => {
      requests.push({ time: performance.now(), host: url.hostname, lat: url.searchParams.get("lat") });
      signalGuard();
      return Response.json({ address: { road: "Synthetic Road", house_number: "12", city: "Synthetic Town" } });
    },
  };
  const first = createReverseGeocoder({ pool: firstPool, ...config });
  const other = createReverseGeocoder({ pool: otherPool, ...config });
  const publicGuard = createReverseGeocoder({ pool: otherPool, ...config, guardEndpoint: publicEndpoint });

  assert.equal(await publicGuard.guard(1, 2, 7), null);
  assert.deepEqual(requests, []);
  const guardJob = first.guard(3, 4, 7);
  await guardStarted;
  const [guard, patrol] = await Promise.all([guardJob, other.patrol("1.000", 2, 7)]);
  assert.equal(guard, "Synthetic Road 12, Synthetic Town");
  assert.deepEqual(patrol, address);
  assert.deepEqual(requests.map(item => item.host), ["synthetic-geocoder.invalid", "nominatim.openstreetmap.org"]);
  assert.ok(requests[1].time - requests[0].time >= 1000);
  assert.equal(requests[1].lat, "1.000");

  assert.deepEqual(await first.patrol(1, 2, 7), address);
  assert.equal(await publicGuard.guard(1, 2, 7), "Synthetic Road 12, Synthetic Town");
  assert.equal(await publicGuard.guard(1, 2, 9), null);
  assert.equal(requests.length, 2);
  assert.deepEqual(await first.patrol(1, 2, 9), address);
  assert.equal(requests.length, 3);

  await firstPool.query("UPDATE reverse_geocode_cache SET expires_at = clock_timestamp() - INTERVAL '1 second'");
  await first.pruneExpired();
  assert.equal((await firstPool.query("SELECT COUNT(*) AS count FROM reverse_geocode_cache")).rows[0].count, "0");

  const limited = createReverseGeocoder({ pool: otherPool, ...config, fetchImpl: async () =>
    new Response(null, { status: 429, headers: { "Retry-After": "45" } }),
  });
  assert.deepEqual(await limited.patrol(4, 5, 7), UNAVAILABLE);
  const { rows: [gate] } = await firstPool.query("SELECT available_at > clock_timestamp() + INTERVAL '40 seconds' AS cooling FROM reverse_geocode_gate");
  assert.ok(gate.cooling);
  assert.equal(await first.guard(6, 7, 7), null);
  assert.equal(requests.length, 3);
});
