# Notification parameter change traceability (Stage 1.1)

The read-only `/settings/operational-config` contract adds `notification_history` without changing authentication, permission policy, tenant scope, current values or dynamic telemetry. A lazy, single-flight reader projects the existing public GitHub production deployment/status records. It never writes a database, repository, deployment, environment or provider. There is no migration, secret or background schedule. Existing RBAC/tenant/credential audit tables have domain-specific schemas and are not repurposed.

## Stable identities and source snapshots

- Dashboard: `dashboard.in_app_alerts`, `dashboard.desktop_notifications`, `dashboard.sound_alerts` in `src/config/notification-parameters.json`.
- Backend: `guard.patrol_reminders`, `guard.patrol_reminder_minutes`, `guard.patrol_scan_open_minutes` in `settings/notification-parameters.json`.

Snapshots describe `value` and a reviewed `behavior_revision`; these are declarations of implementation/semantics, not feature switches. Backend regression tests compare the snapshot to actual execution constants and implementation flags. Future substantive behavior changes that preserve a displayed scalar must also update the reviewed behavior revision; arbitrary program semantics cannot be inferred automatically. Cosmetic changes must not change that revision. Future Dashboard capability changes must keep its declaration and the existing Backend implementation-status contract consistent.

The value/event comparison is automatic. A confirmed successful deployment contributes a source snapshot from its exact SHA, parsed as bounded JSON only. Equal value/revision pairs produce no event, irrespective of a changed commit, publisher, deployment ID or repeated success status. A later rollback to a different known snapshot creates a new event, including reactivation of the accepted seed deployment via a new success status. An event records stable ID, previous/new descriptors, observed successful-deployment timestamp, publisher identity/type, repository, commit, deployment ID, status ID and deterministic event hash. History is reconstructed in success-status chronological order, not commit-author date order.

## Historical baseline and responsibility

The Stage 1 accepted release is a **known-value checkpoint**, not six fabricated changes:

- Backend GitHub deployment `8151757035`, SHA `bfa3b43759afc3baf9dd4cfb0a7cd9340fdb7828`, confirmed success `2026-11-29T21:33:18Z`.
- Dashboard GitHub deployment `8151963720`, SHA `06bf370323e3309d644cf2b87ee3c8c264b63970`, confirmed success `2026-11-29T21:50:21Z`.

Those deployment dates are deliberately NOT assigned to parameter `Last changed`. Historical source evidence alone does not establish production activation or responsible people. Four parameters remain Unknown. Two timing rules have recovered successful-deployment evidence: GitHub deployment 6512275496 / status 18496019631, source 24577be7412b0c1ff4e1cd6c34ca2ecf47a3b766, success 2026-09-17T21:15:44Z (18 September, 00:15:44 Europe/Athens). The preceding source used per-site timing with fallback 5; this release introduced canonical fixed 15/5 bindings. Previous per-site scalar values remain Unknown; no invented 5-to-15 scalar transition. The pinned Railway bot verifies an automation mechanism, not a responsible human. Git author, committer, deployment requester, status publisher, approver and Owner are different roles.

Future `Changed by` identifies a **deployment automation mechanism** only when the status publisher matches the pinned GitHub App bot identity for that source. The publisher ID/login is recorded separately with its exact role. A human publisher (including Noctua76) is NOT inferred to be the change actor: Changed by stays Unknown. No author, approver, personal operator or Owner is inferred. GitHub Pages currently publishes statuses under a user account; those records do not verify a change actor by themselves. The timestamp means successful deployment **observed at**, not an exact all-instance cutover or code-author time.

## Failure boundaries and retention

- Configuration reads remain immediate: first read starts asynchronous metadata refresh and returns Unknown history. Existing 30-second Dashboard configuration polling may subsequently obtain the cache.
- Metadata cache TTL: one hour; one total eight-second refresh deadline; no credentials, redirects or API execution. GitHub public API quotas can make metadata unavailable. Authentication is unchanged and anonymous/denied requests cannot trigger a metadata read.
- Read bounds: three deployment pages of 100, at most 50 relevant deployment records, fewer than 100 statuses per record and bounded JSON payloads. Missing seed, missing snapshot/status, quota/HTTP failures, timeout, unsupported old rollback target or incomplete history fails closed to Unknown with a sanitized reason.
- Only a value matching the current runtime is displayed; Dashboard behavior revision must also match its local snapshot. No status/telemetry fallback is used as provenance.
- Existing GitHub deployment records are the durable upstream evidence, not a new immutable local audit store. They remain deletable by privileged GitHub actors. This projection cannot prove that an intermediate upstream record was deleted; it is not a tamper-evident compliance archive.
- Old deployments predating the checkpoint without snapshots are not invented. Reactivating an older deployment record that falls outside the bounded discovery window is not provable and requires evidence reconciliation; do not assert coverage of all platform-native rollback paths.
- The ledger is reconstructed on authorized reads, not an independent continuously running collector. Mixed active versions cannot be resolved into a single precise physical cutover; value mismatch is Unknown.

Release metadata failures never block panic, scheduling, push delivery or configuration values. No external integration is exercised by tests; GitHub transport is mocked.

## Proposed release order (not authorized here)

Backend first, then Dashboard after independent acceptance. Initial releases with unchanged values/revisions create no change event; metadata-only instrumentation is not a substantive configuration change. Older Backend responses have no `notification_history`; the new modal renders Unknown. No Guard release, migration or key/environment change is needed.

## Historical Source of Truth Matrix

| Parameter | Verified source evidence | Classification | Last actual production change / responsible actor |
|---|---|---|---|
| In-App Alerts | Dashboard Site Monitoring polling `0c116240f6bf1d55214ae08064fde7f774548985` (2026-05-22); live incident timeline `6f14214756ec3555b24034b9c94e1537763a9710` (2026-05-24); auth/permission flow `19e8329023f9c45ac14c288f7adfe691d8d91f53` (2026-09-21). | Actual implementation and later access behavior; not the November Settings label change. These are identified changes, not an exhaustive proof of a single last semantic edit. | Unknown / Unknown; no invented activation timestamp or human attribution. |
| Desktop Notifications | No Notification API implementation found in inspected Dashboard source/history paths; Stage 1 corrected the decorative Enabled indication. | No implementation established; presentation correction is not enabling/disabling a mechanism. | Unknown / Unknown (no real change event proven). |
| Sound Alerts | No Audio/AudioContext/play mechanism found in inspected Dashboard source/history paths; Stage 1 corrected the decorative indication. | No implementation established; presentation-only correction. | Unknown / Unknown. |
| Patrol Reminders | Backend scheduler introduced by `03dd5590e6e09fa19d4bfe02540c5ccf36dbb883` (2026-06-29); lifecycle integration `24577be7412b0c1ff4e1cd6c34ca2ecf47a3b766` (2026-09-17). | Implementation and later scheduling/lifecycle behavior; no such logic is changed here. | Unknown / Unknown; source dates are not production activation proof. |
| Patrol reminder before schedule | `PATROL_TIMING.revealMinutesBefore = 15` introduced/consumed in `24577be7412b0c1ff4e1cd6c34ca2ecf47a3b766` (2026-09-17T14:14:18-07:00). All four revisions of lifecycle.js inspected retain 15. Earlier June scheduler used configurable reminder values/fallback 5; not equivalent to today's fixed 15-minute rule. | Actual rule source, followed by refactors with unchanged value. | Verified binding-change observation: 2026-09-17T21:15:44Z / Railway deployment automation. Previous per-site scalar Unknown; GitHub deployment 6512275496, status 18496019631. |
| Patrol scan opens before schedule | `PATROL_TIMING.scanOpenMinutesBefore = 5` introduced/consumed in the same September commit; all four lifecycle.js revisions retain 5. | Actual rule source; later file changes do not change this parameter. | Same verified binding-change observation / Railway deployment automation; prior per-site scalar Unknown. |

Source dates above are repository evidence only. Stage 1 Backend/Settings commits and build 563 are presentation/configuration-contract alignment and deployments, not new implementations or timing changes. No commit author/committer was promoted to responsible actor.

## Superseding durability addendum

The read-window, ephemeral cache and unavailable-clears-history descriptions above describe the original reviewed candidate. They are superseded by [notification-history-durability.md](notification-history-durability.md): durable Git checkpoints, automatic release capture, complete paginated reconciliation, build/runtime restart checkpoints and explicit verification freshness. Historical evidence and attribution boundaries above remain unchanged.
