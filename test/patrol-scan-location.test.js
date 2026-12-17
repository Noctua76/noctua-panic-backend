const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { once } = require("node:events");
const { createDashboardRbac } = require("../auth/dashboard-rbac");
const { sensitiveResponseCache } = require("../security/sensitive-response-cache");
const { createPatrolScanLocation } = require("../patrol/scan-location");

const privateEndpoint = "https://synthetic-geocoder.invalid/reverse";

async function fixture(t, { reverseEndpoint = privateEndpoint, responseAddress, fetchError = false, now } = {}) {
  const reads = [];
  const requests = [];
  const pool = {
    async query(sql, params) {
      assert.match(sql, /^\s*SELECT scan\.latitude, scan\.longitude/);
      assert.match(sql, /WHERE scan\.id = \$1 AND scan\.site_id = \$2 AND site\.company_id = \$3/);
      reads.push(params);
      const [scanId, siteId, companyId] = params;
      if (siteId !== 8 || companyId !== 2) return { rows: [] };
      return { rows: [{ latitude: scanId === 11 ? "91" : "0.0000", longitude: "23.50001" }] };
    },
  };
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (fetchError) throw Error("Synthetic provider failure");
    return Response.json({ address: responseAddress, display_name: "Unverified display label" });
  };
  const service = createPatrolScanLocation({ pool, reverseEndpoint, fetchImpl, now });
  const app = express();
  app.use(sensitiveResponseCache);
  app.get("/patrols/sites/:siteId/scans/:scanId/location", (req, res, next) => {
    const bearer = req.get("Authorization");
    if (!bearer) return res.sendStatus(401);
    req.auth = {
      effective_company_id: bearer === "Bearer other-tenant" ? 47 : 2,
      permissions: bearer === "Bearer view-denied" ? [] : ["patrols.view"],
    };
    next();
  }, createDashboardRbac({ pool }).requirePermission("patrols.view"),
  service.handle);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const read = (suffix = "/8/scans/10/location", authorization = "Bearer operator") => fetch(
    `http://127.0.0.1:${server.address().port}/patrols/sites${suffix}`,
    { headers: authorization ? { Authorization: authorization } : {} }
  );
  return { read, reads, requests, enabled: service.enabled };
}

test("scan location uses the authorized record's exact GPS and returns a full address when available", async (t) => {
  const { read, requests, reads } = await fixture(t, {
    responseAddress: {
      road: "Synthetic Avenue", house_number: "12", suburb: "Synthetic District",
      city: "Synthetic City", postcode: "123 45", country: "Synthetic Country",
    },
  });
  const response = await read("/8/scans/10/location?lat=38&lon=24");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await response.json(), {
    status: "ok", location: { kind: "address", label: "Synthetic Avenue 12, 123 45 Synthetic City, Synthetic Country" },
  });
  assert.deepEqual(reads, [[10, 8, 2]]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.origin, "https://synthetic-geocoder.invalid");
  assert.equal(requests[0].url.searchParams.get("lat"), "0.0000");
  assert.equal(requests[0].url.searchParams.get("lon"), "23.50001");
  assert.equal(requests[0].options.redirect, "error");
});

test("scan location falls back to the area or municipality without a street number", async (t) => {
  const { read } = await fixture(t, { responseAddress: { road: "Synthetic Avenue", municipality: "Synthetic Municipality" } });
  assert.deepEqual((await (await read()).json()).location, { kind: "area", label: "Synthetic Municipality" });
});

test("scan location is unavailable when there is no usable area or valid GPS", async (t) => {
  const { read, requests } = await fixture(t, { responseAddress: { country: "Synthetic Country", road: "Synthetic Avenue" } });
  const unavailable = { kind: "unavailable", label: null };
  assert.deepEqual((await (await read()).json()).location, unavailable);
  assert.equal(requests.length, 1);
  assert.deepEqual((await (await read("/8/scans/11/location")).json()).location, unavailable);
  assert.equal(requests.length, 1);
});

test("scan lookup checks auth, permission, site and tenant before using the geocoder", async (t) => {
  const { read, reads, requests } = await fixture(t);
  assert.equal((await read(undefined, "")).status, 401);
  assert.equal((await read(undefined, "Bearer view-denied")).status, 403);
  assert.equal((await read(undefined, "Bearer other-tenant")).status, 404);
  assert.equal((await read("/9/scans/10/location")).status, 404);
  assert.equal((await read("/8/scans/99999999999999/location")).status, 404);
  assert.deepEqual(reads, [[10, 8, 47], [10, 9, 2]]);
  assert.deepEqual(requests, []);
});

test("the approved endpoint serves cached locations and refreshes them after expiry", async (t) => {
  let time = Date.now();
  const { read, requests, enabled } = await fixture(t, {
    responseAddress: { town: "Synthetic Town" },
    now: () => time,
  });
  assert.equal(enabled, true);
  const area = { kind: "area", label: "Synthetic Town" };
  assert.deepEqual((await (await read()).json()).location, area);
  assert.deepEqual((await (await read()).json()).location, area);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.searchParams.get("zoom"), "18");
  assert.match(requests[0].options.headers["User-Agent"], /^AegisLinkSecurityOperations\//);
  time += 25 * 60 * 60 * 1000;
  assert.deepEqual((await (await read()).json()).location, area);
  assert.equal(requests.length, 2);
});

test("absent configuration and all public Nominatim URLs leave Scan Location disabled without network traffic", async (t) => {
  for (const reverseEndpoint of ["", "http://nominatim.openstreetmap.org/reverse",
    "https://nominatim.openstreetmap.org/reverse", "https://nominatim.openstreetmap.org./reverse"]) {
    const { read, reads, requests, enabled } = await fixture(t, { reverseEndpoint });
    assert.equal(enabled, false);
    const response = await read();
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { status: "disabled" });
    assert.deepEqual([reads, requests], [[], []]);
  }
});

test("a provider failure returns unavailable and leaves the saved scan intact", async (t) => {
  const { read, requests } = await fixture(t, { fetchError: true });
  assert.deepEqual((await (await read()).json()).location, { kind: "unavailable", label: null });
  assert.equal(requests.length, 1);
});
