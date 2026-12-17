# Last Patrol Scan Location

The Last Patrol dialog can look up an address when it opens. The Backend uses the GPS saved with the authorized scan, returns the full address or a locality, and leaves the scan record intact. The Dashboard credits OpenStreetMap for a result and links directly to the original recorded GPS. When the Backend has no eligible endpoint, the dialog hides Scan Location and still opens the original GPS.

The optional `PATROL_SCAN_REVERSE_GEOCODE_URL` is read by Last Patrol alone. It is unset for the current release candidate. An independently approved HTTPS Nominatim-compatible endpoint could be configured for this feature only. Any replacement provider must have its usage conditions verified, including any upstream public quota. A temporary, bounded cache keeps results per company and coordinate pair for 24 hours, or one hour for a confirmed no-result. Transport failures are not cached. Switching the endpoint requires restarting the Backend. No database migration or new service is included.

## Public Nominatim review

The [public Nominatim policy](https://operations.osmfoundation.org/policies/nominatim/) caps the combined traffic of the application at one request per second. The production guard-location and Panic Alert paths currently reach the public service independently. In the before-and-after synthetic comparison, a guard movement and a Panic Alert from different uncached points start two requests within the same second. A limiter in Last Patrol alone cannot enforce the combined limit. This candidate therefore rejects public OpenStreetMap endpoints for Last Patrol and leaves the existing guard and Panic paths intact.

For separate review, one option is to route all requests to the public provider through a shared coordinator, validate if each use is allowed by its policy, and verify that deferral or failure has no impact on incident creation or dispatch. A distinct approved endpoint dedicated to Last Patrol would avoid adding its traffic to the legacy public quota. Neither configuration is enabled by this change.
