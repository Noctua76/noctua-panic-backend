const { setTimeout: delay } = require("node:timers/promises");
const { createPatrolScanLocation } = require("../patrol/scan-location");

const points = [
  ["Acropolis Museum, Greece", "37.968449", "23.728522"],
  ["British Museum, United Kingdom", "51.519413", "-0.126957"],
  ["Tokyo Tower, Japan", "35.658581", "139.745433"],
  ["Pen y Fan summit, rural Wales", "51.883100", "-3.436800"],
];

async function main() {
  const apiKey = process.env.PATROL_SCAN_GEOAPIFY_API_KEY?.trim();
  if (!apiKey) {
    console.error("Set PATROL_SCAN_GEOAPIFY_API_KEY in this test process.");
    process.exitCode = 1;
    return;
  }

  for (const [point, latitude, longitude] of points) {
    let provider;
    let location;
    let routeStatus = 200;
    const service = createPatrolScanLocation({
      enabled: true,
      apiKey,
      pool: { query: async () => ({ rows: [{ latitude, longitude }] }) },
      fetchImpl: async (url, options) => {
        try {
          const response = await fetch(url, options);
          provider = { httpStatus: response.status };
          if (response.ok) {
            const result = (await response.clone().json()).results?.[0];
            provider.result = result ? {
              formatted: result.formatted,
              area: result.suburb || result.district || result.municipality || result.city || result.town || result.village,
              type: result.result_type,
              distanceMeters: result.distance,
              confidence: result.rank?.confidence,
              source: result.datasource?.sourcename,
            } : null;
          }
          return response;
        } catch {
          provider ??= { httpStatus: null };
          provider.error = "Unable to read Geoapify response";
          throw new Error("Geoapify smoke test request failed");
        }
      },
    });
    await service.handle({ params: { siteId: "1", scanId: "1" }, auth: { effective_company_id: 1 } }, {
      status(code) { routeStatus = code; return this; },
      json(body) { location = body.location; },
    });
    console.log(JSON.stringify({ point, provider, routeStatus, location }));
    if (provider?.httpStatus !== 200 || provider.error || routeStatus !== 200 || !location) process.exitCode = 1;
    if (provider?.httpStatus === 401 || provider?.httpStatus === 403 || provider?.httpStatus === 429) return;
    await delay(250);
  }
}

main().catch(() => {
  console.error("Geoapify smoke test failed.");
  process.exitCode = 1;
});
