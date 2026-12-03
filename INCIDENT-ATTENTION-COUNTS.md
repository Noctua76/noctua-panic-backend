# Additive monitoring aggregates

`GET /incidents/site-monitoring` retains its existing `status` and `cards` response, and adds:

```json
{"open_incident_counts":{"active":2,"in_progress":3}}
```

One parameterized aggregate query counts all open incident rows joined to their owning Site, restricted to `req.auth.effective_company_id`. It has no latest-per-site LIMIT or history/timeline cutoff; multiple incidents in a Site contribute separately. Only two numbers leave the new query. Existing requireAuth and incidents.view enforcement remain unchanged, including System Owner effective-tenant scope. Request query/body tenant overrides are not used.

The existing Active → In Progress UPDATE and the existing card query/mapping are unchanged. The aggregate query runs after those existing operations. It introduces no migration, retention change, dispatch or background process. If aggregate retrieval fails, status/cards remain available and `open_incident_counts` is null; diagnostics expose only a fixed code. Null means unavailable, never confirmed zero.

Rollout: Backend first, then Dashboard PR #29. Old Dashboard consumers ignore the additive property. New Dashboard with an old Backend preserves card display, shows unknown counts initially, and retains previous counts as stale if the property later disappears. It never falls back to retrieving /incidents/live history. No new interval or infrastructure.

Tests register the actual existing handler without importing server.js/startup integrations, use actual RBAC enforcement, and verify real PostgreSQL count semantics in an isolated synthetic schema. No production service/dispatch is used.

STOP AT INDEPENDENT MERGE ACCEPTANCE. No merge or deployment.
