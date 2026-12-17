# Patrol reverse geocoding

The Last Patrol dialog requests an address after it opens. The Backend uses the GPS saved with the authorized scan and sends the coordinates and formatting parameters to the configured endpoint. The address uses a street and house number if available, then a locality or municipality. The Dashboard credits OpenStreetMap and links to the original recorded GPS separately.

## Configuration for approved rollout

- Set `PATROL_SCAN_REVERSE_GEOCODE_URL=https://nominatim.openstreetmap.org/reverse` to select public Nominatim after approval. An empty value suspends the lookup. To change providers, set a different HTTPS Nominatim-compatible reverse endpoint and restart the Backend to load the configuration. The URL accepts no query parameters, credentials or redirects.
- `GUARD_REVERSE_GEOCODE_URL` optionally selects an endpoint for the existing guard-position and incident address lookups. Its default follows the patrol endpoint. When it points to public Nominatim, those lookups can reuse a matching cached address for the same company but do not send new requests themselves. Raw GPS, existing saved addresses and panic notifications remain available. A separately approved compatible endpoint can provide new guard and incident addresses.
- The [public Nominatim usage policy](https://operations.osmfoundation.org/policies/nominatim/) limits the whole application to one request per second and asks for a recognizable application User-Agent, attribution, caching and a switchable provider. Use the public service for moderate, user-triggered lookups and only for coordinates authorized for disclosure to it. Do not send personal data or confidential material.

## Shared limits and cache

Apply the additive migration `2026-12-18-shared-reverse-geocoding.sql` before enabling the endpoint. Use one shared PostgreSQL database for every caller and replica that makes reverse-geocoding requests. Retire the older Backend version that calls Nominatim directly before enabling the new endpoint. The database lease serializes requests across callers and deployments sharing that database. The next request must wait at least one second after the previous request completes. A provider `429` also applies its retry window. During database failure the lookup returns unavailable.

Cache entries are scoped to company, endpoint and the coordinate pair. They retain only the derived address labels for up to 24 hours, or one hour for a valid no-result response. The cache is pruned by the existing five-minute housekeeping interval. Transport failures are not cached. Confirm the guard and incident reverse-geocoding behavior with the chosen configuration before production rollout.
