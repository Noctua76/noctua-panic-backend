const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const vm = require("node:vm");
const { Pool } = require("pg");
const guardLocation = require("../guard-location");
const { INCIDENT_RULES } = require("../operational-rules");
const { createAlertDispatcher } = require("../notifications/alert-dispatch");
const { isolateIncidentNotifications } = require("../notifications/email-notifications");

const root = path.join(__dirname, "..");
const production = "352cf4c19082abbe634c4737ff1929cd128c3b22";
const fromProduction = file => execFileSync("git", ["show", `${production}:${file}`], { cwd: root, encoding: "utf8" });
const fromCandidate = file => readFileSync(path.join(root, file), "utf8");
const databaseUrl = process.env.TEST_DATABASE_URL;

function block(source, begin, end) {
  const start = source.indexOf(begin);
  const finish = source.indexOf(end, start);
  assert.ok(start >= 0 && finish > start, begin);
  return source.slice(start, finish);
}

function alertRoute(source) {
  return block(source, "app.post('/alert'", "app.get(");
}

function guardLocationRoute(source) {
  return block(source, "async function reverseGeocode(", 'app.get(\r\n  "/guards/live-locations"');
}

test("the legacy guard lookup, Panic route and delivery routing match the deployed production source", () => {
  const baseline = fromProduction("server.js");
  const candidate = fromCandidate("server.js");
  assert.equal(guardLocationRoute(candidate), guardLocationRoute(baseline));
  assert.equal(alertRoute(candidate), alertRoute(baseline));
  for (const file of [
    "guard-location.js", "operational-rules.js", "notifications/alert-dispatch.js",
    "notifications/recipients.js", "notifications/vonage.js", "notifications/email-notifications.js",
  ]) {
    assert.equal(fromCandidate(file), fromProduction(file), file);
  }
});

function response() {
  return { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}

async function exercise(source, pool) {
  const handlers = new Map();
  const lookups = [];
  const deliveries = [];
  const questionnaire = [];
  let emailKicks = 0;
  const alertDispatcher = createAlertDispatcher({
    pool, env: { PUBLIC_BACKEND_URL: "https://synthetic.invalid", VONAGE_FROM_NUMBER: "440000000000" },
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://rest.nexmo.com/sms/json");
      deliveries.push(["sms", new URLSearchParams(options.body).get("to")]);
      return Response.json({ messages: [{ status: "0", "message-id": "synthetic-message" }] });
    },
    voiceClient: { voice: { async createOutboundCall(call) {
      deliveries.push(["voice", "+" + call.to[0].number]);
      return { uuid: "synthetic-voice" };
    } } },
  });
  let releaseLookups;
  const bothStarted = new Promise(resolve => { releaseLookups = resolve; });
  const context = {
    app: { post: (pathname, _auth, handler) => handlers.set(pathname, handler) },
    ...guardLocation, pool, alertDispatcher, INCIDENT_RULES, isolateIncidentNotifications,
    requireGuardAuth: () => {}, console, emailNotifications: { kick: () => emailKicks++ },
    questionnaireRuntime: { enabled: false, captureColumns: "", captureValues: "", enqueue: id => questionnaire.push(id) },
    fetch: async input => {
      const url = new URL(input);
      assert.equal(url.host, "nominatim.openstreetmap.org");
      assert.equal(url.pathname, "/reverse");
      const lat = Number(url.searchParams.get("lat"));
      lookups.push({ lat, lon: Number(url.searchParams.get("lon")), time: performance.now() });
      if (lookups.length === 2) releaseLookups();
      await bothStarted;
      return Response.json({ address: {
        road: lat === 10.02 ? "Synthetic Guard Street" : "Synthetic Panic Street",
        house_number: "12", city: "Synthetic Town",
      } });
    },
  };
  vm.createContext(context);
  vm.runInContext(guardLocationRoute(source), context);
  vm.runInContext(alertRoute(source), context);

  const guard = { guard_id: 1, session_id: 1, site_id: 1, company_id: 1 };
  const locationResponse = response();
  const alertResponse = response();
  const deadline = setTimeout(releaseLookups, 1000);
  try {
    await Promise.all([
      handlers.get("/guard/location")({ guard, body: { latitude: 10.02, longitude: 20.02, accuracy: 10 } }, locationResponse),
      handlers.get("/alert")({ guard, body: {
        latitude: 10.04, longitude: 20.04, accuracy: 15, battery: 62, source: "webapp",
        triggeredAt: "2026-12-17T10:00:00Z",
      } }, alertResponse),
    ]);
  } finally { clearTimeout(deadline); }

  assert.equal(locationResponse.code, 200);
  assert.equal(alertResponse.code, 200);
  assert.deepEqual(lookups.map(({ lat, lon }) => [lat, lon]).sort((a, b) => a[0] - b[0]), [[10.02, 20.02], [10.04, 20.04]]);
  const intervalMs = lookups[1].time - lookups[0].time;
  assert.ok(intervalMs < 1000, "the current paths start distinct public requests within the same second");

  const { rows: [session] } = await pool.query(`
    SELECT last_latitude::float AS lat, last_longitude::float AS lon, last_location_address AS address
    FROM guard_sessions WHERE id = 1
  `);
  assert.deepEqual(session, { lat: 10.02, lon: 20.02, address: "Synthetic Guard Street 12, Synthetic Town" });
  const { rows: [incident] } = await pool.query(`
    SELECT id, company_id, site_id, guard_ref, status, incident_latitude::float AS lat,
           incident_longitude::float AS lon, incident_address AS address
    FROM incidents
  `);
  assert.deepEqual(incident, {
    id: alertResponse.body.incident.id, company_id: 1, site_id: "1", guard_ref: "1", status: "active",
    lat: 10.04, lon: 20.04, address: "Synthetic Panic Street 12, Synthetic Town",
  });
  assert.deepEqual(questionnaire, [incident.id]);
  assert.equal(emailKicks, 1);
  assert.equal(alertResponse.body.email.status, "queued");
  assert.equal(alertResponse.body.dispatch.status, "completed");
  assert.deepEqual(deliveries.sort(), [["sms", "+440000000001"], ["voice", "+440000000002"]]);
  const { rows: events } = await pool.query(`
    SELECT event_type, company_id, site_id, guard_id, recipient_phone, status
    FROM alert_events WHERE incident_id = $1 ORDER BY event_type
  `, [incident.id]);
  assert.deepEqual(events.map(event => event.event_type),
    ["SMS_NOTIFICATION_RESULT", "VOICE_CALL_SUBMITTED", "WEBAPP_ALERT"]);
  assert.ok(events.every(event => event.company_id === 1 && String(event.site_id) === "1" && String(event.guard_id) === "1"));
  const { id, ...incidentDetails } = incident;
  return { session, incident: incidentDetails, events, deliveries, emailKicks, intervalMs };
}

test("before and after: guard movement and a new Panic location resolve and route notifications on PostgreSQL", {
  skip: !databaseUrl && "TEST_DATABASE_URL required",
}, async t => {
  assert.ok(["127.0.0.1", "localhost", "::1"].includes(new URL(databaseUrl).hostname));
  const admin = new Pool({ connectionString: databaseUrl });
  const db = "geo_compat_" + randomUUID().replaceAll("-", "");
  const url = new URL(databaseUrl);
  url.pathname = "/" + db;
  await admin.query(`CREATE DATABASE ${db} TEMPLATE template0`);
  const pool = new Pool({ connectionString: url.toString() });
  t.after(async () => {
    await pool.end();
    try { await admin.query(`DROP DATABASE ${db}`); } finally { await admin.end(); }
  });
  await pool.query("DROP SCHEMA public CASCADE");
  await pool.query(fromCandidate("test/fixtures/guard-operational-production-schema.sql"));
  await pool.query("SET search_path TO public, pg_catalog");
  await pool.query(`
    INSERT INTO companies (id, name, site_prefix) VALUES (1, 'Synthetic Tenant', 'SYN'), (2, 'Other Tenant', 'OTH');
    INSERT INTO sites (id, company_id, name, status, site_number, site_code) VALUES (1, 1, 'Synthetic Site', 'active', 1, 'SYN-001');
    INSERT INTO guards (id, full_name, username, site_id, password_hash) VALUES (1, 'Synthetic Guard', 'synthetic.guard', 1, 'SYNTHETIC');
    INSERT INTO guard_sessions (id, guard_id, site_id, last_latitude, last_longitude, last_reverse_geocode_at)
    VALUES (1, 1, 1, 10.00, 20.00, '2000-01-01');
    INSERT INTO alert_recipients (company_id, full_name, phone, sms_enabled, voice_enabled) VALUES
      (1, 'Synthetic SMS', '+440000000001', true, false),
      (1, 'Synthetic Voice', '+440000000002', false, true),
      (2, 'Other Tenant Recipient', '+440000000003', true, true);
  `);

  const client = await pool.connect();
  const run = async source => {
    await client.query("BEGIN");
    try { return await exercise(source, client); } finally { await client.query("ROLLBACK"); }
  };
  try {
    const { intervalMs: beforeMs, ...before } = await run(fromProduction("server.js"));
    const { intervalMs: afterMs, ...after } = await run(fromCandidate("server.js"));
    assert.deepEqual(after, before);
    t.diagnostic(`Two legacy geocodes began within ${beforeMs.toFixed(1)} ms before and ${afterMs.toFixed(1)} ms after; all transport calls were simulated.`);
  } finally { client.release(); }
});
