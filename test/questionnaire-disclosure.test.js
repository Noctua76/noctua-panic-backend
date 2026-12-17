const test = require("node:test");
const assert = require("node:assert/strict");
const { createReverseGeocoder } = require("../geocoding/reverse");

test("incident geocoding preserves results without logging sensitive address or upstream error contents", async (t) => {
  const secret = "SYNTHETIC_PRIVATE_ADDRESS";
  const log = t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  let fail = false;
  const geocoder = createReverseGeocoder({
    pool: {
      async query(sql) {
        return sql.startsWith("SELECT result") ? { rows: [] } : { rowCount: 1 };
      },
    },
    guardEndpoint: "https://synthetic-geocoder.invalid/reverse",
    fetchImpl: async () => {
      if (fail) throw new Error(secret);
      return Response.json({ address: { road: secret, house_number: "1", city: "Synthetic" } });
    },
  });
  assert.equal(await geocoder.guard(1, 2, 1), secret + " 1, Synthetic");
  fail = true;
  assert.equal(await geocoder.guard(1, 2, 1), null);
  assert.ok(!JSON.stringify([...log.mock.calls, ...error.mock.calls]).includes(secret));
});
