const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const server = readFileSync(path.join(__dirname, "../server.js"), "utf8");
const start = server.indexOf('app.get("/dashboard/metrics"');
const end = server.indexOf("// DASHBOARD INCIDENT TIMELINE", start);
const fields = ["guardsOnDuty", "activeIncidents", "alertsToday", "responseTime"];
const forbiddenValue = "Do not include database diagnostics in public responses";

async function metrics({ counts = [0, 0, 0], duration, failed = [], companyId = 7 } = {}) {
  const logged = [];
  let query = 0;
  let handler;
  const requireAuth = () => {};
  vm.runInNewContext(server.slice(start, end), {
    app: { get(route, auth, fn) {
      assert.equal(route, "/dashboard/metrics");
      assert.equal(auth, requireAuth);
      handler = fn;
    } },
    requireAuth,
    ...require("../operations/guard-shift-clock"),
    pool: { async query(_sql, params) {
      assert.deepEqual(Array.from(params), [false, companyId]);
      const index = query++;
      if (failed.includes(fields[index])) throw Object.assign(Error(forbiddenValue), { code: "42P01" });
      return { rows: index === 3 ? (duration === undefined ? [] : [{ duration_seconds: duration }]) : [{ count: counts[index] }] };
    } },
    console: { error(...args) { logged.push(args); } },
  });

  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = JSON.parse(JSON.stringify(body)); },
  };
  await handler({ auth: { effective_company_id: companyId }, query: { company_id: 999 } }, res);
  assert.equal(query, 4);
  assert.doesNotMatch(JSON.stringify({ logged, body: res.body }), new RegExp(forbiddenValue));
  return res;
}

test("confirmed zeroes remain numeric, and missing resolution history is distinct", async () => {
  const res = await metrics();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    guardsOnDuty: 0, activeIncidents: 0, alertsToday: 0, responseTime: null, companyId: 7,
    metricStatus: { guardsOnDuty: "available", activeIncidents: "available", alertsToday: "available", responseTime: "no_data" },
  });
});

test("each failed read affects only its own metric and keeps legacy fields", async () => {
  for (const failed of fields) {
    const res = await metrics({ counts: [3, 5, 6], duration: 3727, failed: [failed] });
    assert.equal(res.statusCode, 200);
    const expected = { guardsOnDuty: 3, activeIncidents: 5, alertsToday: 6, responseTime: "1h 2m 7s" };
    for (const field of fields) {
      assert.equal(res.body[field], field === failed ? null : expected[field]);
      assert.equal(res.body.metricStatus[field], field === failed ? "unavailable" : "available");
    }
  }
});

test("confirmed zero duration, invalid values and total failure have separate results", async () => {
  const zero = await metrics({ duration: 0 });
  assert.equal(zero.body.responseTime, "0s");
  assert.equal(zero.body.metricStatus.responseTime, "available");
  const invalid = await metrics({ counts: [undefined, -1, 0], duration: -1 });
  assert.equal(invalid.body.guardsOnDuty, null);
  assert.equal(invalid.body.activeIncidents, null);
  assert.equal(invalid.body.alertsToday, 0);
  assert.equal(invalid.body.metricStatus.responseTime, "unavailable");
  assert.equal(invalid.body.responseTime, null);
  const failure = await metrics({ failed: fields });
  assert.equal(failure.statusCode, 500);
  assert.ok(fields.every(key => failure.body[key] === null && failure.body.metricStatus[key] === "unavailable"));
});
