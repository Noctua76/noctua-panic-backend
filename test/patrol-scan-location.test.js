const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { once } = require("node:events");
const { createDashboardRbac } = require("../auth/dashboard-rbac");
const { sensitiveResponseCache } = require("../security/sensitive-response-cache");
const { createPatrolScanLocation } = require("../patrol/scan-location");

const testKey = "SYNTHETIC_GEOAPIFY_KEY";
const osm = { sourcename: "openstreetmap", attribution: "© OpenStreetMap contributors",
  url: "https://www.openstreetmap.org/copyright" };
const osmCredit = { label: osm.attribution, url: osm.url };
const building = {
  formatted: "Synthetic landmark, 12 Synthetic Avenue, Synthetic City 123 45, Synthetic Country",
  address_line1: "Synthetic landmark", address_line2: "12 Synthetic Avenue, Synthetic City 123 45, Synthetic Country",
  street: "Synthetic Avenue", housenumber: "12", city: "Synthetic City", postcode: "123 45",
  result_type: "building", distance: 18, rank: { confidence: 0.96 }, datasource: osm,
};
const unavailable = { kind: "unavailable", label: null };

async function fixture(t, { enabled = true, apiKey = testKey, results = [], status = 200, fetchError = false, now } = {}) {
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
    if (fetchError) throw Error(`Synthetic provider failure with ${url}`);
    const matches = typeof results === "function" ? results(url.searchParams.get("lang")) : results;
    return Response.json(status === 200 ? { results: matches } : { error: testKey }, { status });
  };
  const service = createPatrolScanLocation({ pool, enabled, apiKey, fetchImpl, now });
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

test("scan location sends the authorized scan's exact GPS to Geoapify EU and displays the postal address without the landmark name", async (t) => {
  const { read, requests, reads } = await fixture(t, { results: [building] });
  const response = await read("/8/scans/10/location?lat=38&lon=24");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await response.json(), {
    status: "ok", location: { kind: "address", label: building.address_line2, source: osmCredit },
  });
  assert.deepEqual(reads, [[10, 8, 2]]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.origin, "https://api-eu.geoapify.com");
  assert.equal(requests[0].url.pathname, "/v1/geocode/reverse");
  assert.equal(requests[0].url.searchParams.get("lat"), "0.0000");
  assert.equal(requests[0].url.searchParams.get("lon"), "23.50001");
  assert.equal(requests[0].url.searchParams.get("apiKey"), testKey);
  assert.equal(requests[0].url.searchParams.get("format"), "json");
  assert.equal(requests[0].url.searchParams.get("limit"), "5");
  assert.deepEqual([...requests[0].url.searchParams.keys()].sort(), ["apiKey", "format", "lat", "limit", "lon"]);
  assert.equal(requests[0].options.redirect, "error");
});

test("an eligible Greek address uses the local postal label and omits the point of interest", async (t) => {
  const { read, requests } = await fixture(t, { results: language => [{
    ...building, country_code: "gr", street: "Συνθετική Οδός", postcode: "12345",
    city: language === "el" ? "Συνθετική Πόλη" : "Synthetic City",
  }] });
  assert.deepEqual((await (await read()).json()).location, {
    kind: "address", label: "Συνθετική Οδός 12, 123 45 Συνθετική Πόλη", source: osmCredit,
  });
  assert.deepEqual(requests.map(request => request.url.searchParams.get("lang")), [null, "el"]);
});

test("an unscored address within 25 meters needs corroborating street, house number and postcode", async (t) => {
  const datasource = { sourcename: "openaddresses", attribution: "© OpenAddresses contributors" };
  const result = { ...building, rank: { popularity: 6.9 }, datasource };
  const { read: readUncorroborated } = await fixture(t, { results: [result] });
  assert.equal((await (await readUncorroborated()).json()).location.kind, "area");
  const { read: readClose } = await fixture(t, { results: [{ ...result, distance: 25 }, building] });
  assert.deepEqual((await (await readClose()).json()).location, {
    kind: "address", label: building.address_line2, source: { label: datasource.attribution, url: "https://openaddresses.io/" },
  });
  const { read: readFar } = await fixture(t, { results: [{ ...result, distance: 26 }, building] });
  assert.equal((await (await readFar()).json()).location.kind, "area");
});

test("nearby sources with conflicting postcodes produce an area without a postal code or distance", async (t) => {
  const { read } = await fixture(t, { results: [
    { ...building, country_code: "jp", rank: { popularity: 6.9 }, datasource: { sourcename: "openaddresses" } },
    { country_code: "jp", distance: 12, postcode: "678-9000", district: "Testōen 3", city: "Ward", state: "Synthetic Prefecture", datasource: osm },
  ] });
  assert.deepEqual((await (await read()).json()).location, {
    kind: "area", label: "Testoen, Synthetic Prefecture", source: osmCredit,
  });
});

test("incomplete, distant, low-confidence or street-level results fall back to an area", async (t) => {
  for (const change of [{ housenumber: "" }, { street: "" }, { postcode: "" }, { distance: 76 }, { distance: null },
    { rank: { confidence: 0.79 } }, { result_type: "street" }]) {
    const { read } = await fixture(t, { results: [{ ...building, ...change, municipality: "Synthetic Municipality" }] });
    assert.deepEqual((await (await read()).json()).location,
      { kind: "area", label: "Synthetic Municipality", source: osmCredit });
  }
});

test("scan location is unavailable when there is no usable area or valid GPS", async (t) => {
  const { read, requests } = await fixture(t, { results: [{ country: "Synthetic Country", street: "Synthetic Avenue" }] });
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
    results: [{ town: "Synthetic Town", datasource: { sourcename: "geonames", attribution: "© GeoNames", url: "https://www.geonames.org/" } }],
    now: () => time,
  });
  assert.equal(enabled, true);
  const area = { kind: "area", label: "Synthetic Town", source: { label: "© GeoNames", url: "https://www.geonames.org/" } };
  assert.deepEqual((await (await read()).json()).location, area);
  assert.deepEqual((await (await read()).json()).location, area);
  assert.equal(requests.length, 1);
  assert.match(requests[0].options.headers["User-Agent"], /^AegisLinkSecurityOperations\//);
  time += 25 * 60 * 60 * 1000;
  assert.deepEqual((await (await read()).json()).location, area);
  assert.equal(requests.length, 2);
});

test("a missing key or disabled feature leaves Scan Location disabled without network traffic", async (t) => {
  for (const config of [{ enabled: false }, { apiKey: "" }, { apiKey: "  " }]) {
    const { read, reads, requests, enabled } = await fixture(t, config);
    assert.equal(enabled, false);
    const response = await read();
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { status: "disabled" });
    assert.deepEqual([reads, requests], [[], []]);
  }
});

test("provider failures return unavailable without caching or disclosing the upstream URL or key", async (t) => {
  for (const failure of [{ fetchError: true }, { status: 429 }, { status: 503 }]) {
    const { read, requests } = await fixture(t, failure);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await (await read()).json(), { status: "ok", location: unavailable });
    }
    assert.equal(requests.length, 2);
  }
});

test("an empty provider result is cached briefly and unsafe attribution URLs are omitted", async (t) => {
  const missing = await fixture(t);
  assert.deepEqual((await (await missing.read()).json()).location, unavailable);
  assert.deepEqual((await (await missing.read()).json()).location, unavailable);
  assert.equal(missing.requests.length, 1);
  const unsafe = await fixture(t, { results: [{
    city: "Synthetic City", datasource: { attribution: "Synthetic data source", url: "javascript:alert(1)" },
  }] });
  assert.deepEqual((await (await unsafe.read()).json()).location.source, { label: "Synthetic data source", url: null });
});
