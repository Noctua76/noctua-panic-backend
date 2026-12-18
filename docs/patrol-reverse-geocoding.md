# Last Patrol Scan Location

Opening Last Patrol requests an address for the scan already associated with the selected site and company. Backend authorization and the site, company and scan match are checked before any outbound request. Only the stored coordinates and reverse-geocoding parameters go to the Geoapify EU endpoint. The original scan remains intact and its GPS link uses the recorded coordinates.

After review, use `PATROL_SCAN_GEOAPIFY_ENABLED=true` and the Backend-only secret `PATROL_SCAN_GEOAPIFY_API_KEY` from a Geoapify Free project. If either is absent, Scan Location is hidden and the provider receives no requests. The existing guard location, Panic Alert and notification routing keep their production behavior. No database migration or new infrastructure is required.

A full address uses the provider's `formatted` value when the result is a building or amenity with an address number. A supplied confidence of at least 0.8 permits a distance of up to 75 m. A reverse result without a confidence score must be within 25 m. Street names are optional for formats that use blocks. Otherwise the most specific usable locality is shown, or **Location unavailable** when none is available or the lookup fails. Results carry the provider's data-source attribution. **Powered by Geoapify** is displayed with a provider link. The temporary per-process cache is scoped by company and coordinate pair. Positive results expire after 24 hours, valid no-results after one hour, and transport or quota failures are not cached.

## Free-plan smoke test

With the test key supplied securely to a local process, run `node scripts/verify-patrol-geoapify.js`. It submits up to four known public coordinates using the same Backend handler and fixed EU endpoint. PostgreSQL is simulated for this command. Its output contains only selected public response fields and the mapped Scan Location value. It never writes the key, request URL or headers to output. Keep this smoke test separate from ordinary CI.

| Point | Coverage |
| --- | --- |
| Acropolis Museum | Greek address formatting |
| British Museum | UK address formatting |
| Tokyo Tower | Japanese address or locality formatting |
| Pen y Fan summit | Rural fallback |

Use the [Geoapify reverse API documentation](https://apidocs.geoapify.com/docs/geocoding/reverse-geocoding/) and [Free plan limits and attribution](https://www.geoapify.com/pricing/index.html) for review.
