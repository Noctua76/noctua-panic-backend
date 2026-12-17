# Live Incidents workspace API

Both reads require an authenticated effective tenant with `incidents.view`. Company context comes from the session. A query parameter cannot select another tenant. Responses use the existing private no-store policy. No schema migration is required.

| Read | Query | Response |
| --- | --- | --- |
| `GET /incidents/site-monitoring` | Existing parameters and behavior. | Legacy site cards, aggregate and optional legacy focused record. |
| `GET /incidents/site-monitoring?workspace=open` | `workspace=open\|active\|in_progress`, optional `search`, `site_id`, `limit`, `offset`, `focused_incident_id`. | `status`, `open_incident_counts`, `workspace` containing the filtered page, tenant-wide counts, per-site open counts, eligible sites, company timezone, confirmation timestamp and optional exact incident. |
| `GET /incidents/history` | Optional `search`, `site_id`, `date` (YYYY-MM-DD), `limit`, `offset`, `focused_incident_id`. | `status`, `history` containing the filtered page, sites including archived sites, company timezone and optional exact resolved incident. |
| `GET /incidents/resolved` | Existing parameters and behavior. | Legacy response retains the ten-record default. |

Pages include `items`, `total`, `offset`, `limit`, `previous` and `next`. The default limit is 20 and the maximum is 50. Continuations are offsets interpreted within the authenticated tenant and current filters. Open sorts Active before In Progress, then by recorded priority (Critical, High, Medium, Normal, Low, unknown), trigger timestamp descending, and incident ID descending. History sorts by resolution timestamp descending and ID descending. Search is literal and case-insensitive across reference, site and recorded guard.

Explicit incident company ownership must match the site. Legacy records without a stored company use the site as their ownership evidence. Missing or out-of-tenant guard identities are omitted. Archived sites remain in authorized history and are outside the open queue and counts. Channel data in the workspace is associated with the incident and tenant. Missing channel evidence is null. Date filters use midnight and the following midnight in the company time zone, converted using the existing database writer convention for legacy timestamp columns.

Deploy the Backend candidate before the Dashboard, after independent acceptance. Build 589 calls the unmodified legacy response shapes. During rollback, restore Build 589 before rolling back the Backend if a backend rollback is required. Existing resolution actions and history remain in PostgreSQL. Rollback does not require reversing a migration or changing data.
