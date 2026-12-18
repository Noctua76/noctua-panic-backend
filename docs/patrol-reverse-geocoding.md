# Last Patrol Scan Location

Opening Last Patrol requests an address for the scan already associated with the selected site and company. Backend authorization and the site, company and scan match are checked before any outbound request. Only the stored coordinates and reverse-geocoding parameters go to the Geoapify EU endpoint. The original scan remains intact and its GPS link uses the recorded coordinates.

After review, use `PATROL_SCAN_GEOAPIFY_ENABLED=true` and the Backend-only secret `PATROL_SCAN_GEOAPIFY_API_KEY` from a Geoapify Free project. If either is absent, Scan Location is hidden and the provider receives no requests. The existing guard location, Panic Alert and notification routing keep their production behavior. No database migration or new infrastructure is required.

**Address** requires a building or amenity with a street, number, postcode and locality. A supplied confidence of at least 0.8 permits a distance of up to 75 m. Without a confidence score, the result must be within 25 m and corroborated by another nearby result with the same street, number and postcode. A conflicting postcode from a different nearby data source limits the result to **Area**. Greek addresses request Greek labels once the address qualifies, and the displayed postal address excludes the point of interest name. Other addresses use the applicable postal lines from the provider. The distance is used only to assess the geocoding result and is omitted from the response.

**Area** shows a useful locality without postal details. In the case of conflicting postal evidence in Japanese urban districts, use the neighborhood name from the district and its prefecture. **Location unavailable** covers empty results and failures. The result carries the data-source credit alongside **Powered by Geoapify**. The temporary per-process cache is scoped by company and coordinate pair. Positive results expire after 24 hours, valid no-results after one hour, and transport or quota failures are not cached.

## Free-plan smoke test

With the test key supplied securely to a local process, run `node scripts/verify-patrol-geoapify.js`. It submits four known public coordinates using the same Backend handler and fixed EU endpoint. PostgreSQL is simulated for this command. Its output contains selected public response fields, the mapped Scan Location value and the assertion outcome. It keeps the key, request URL and headers out of output. Keep this smoke test separate from ordinary CI.

| Point | Coverage |
| --- | --- |
| Acropolis Museum | Address · Διονυσίου Αρεοπαγίτου 15, 117 42 Αθήνα |
| British Museum | Area · Bloomsbury |
| Tokyo Tower | Area · Shibakoen, Tokyo |
| Pen y Fan summit | Area · Llanfrynach Community |

Use the [Geoapify reverse API documentation](https://apidocs.geoapify.com/docs/geocoding/reverse-geocoding/) and [Free plan limits and attribution](https://www.geoapify.com/pricing/index.html) for review.
