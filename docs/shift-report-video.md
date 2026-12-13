# Shift Report video — V1 candidate

Current bases (13 December 2026): Backend faf8f084542d53dec35a1cec9a20361ba05afe42; Dashboard d1a512c2a5679a8a708ee0521637716100d95eab; Guard db891f6ee0696a0b25063261e0b15f48f817abe7.

One multitenant implementation; ALD is the first enabled company, not a separate code path. Policies default OFF. No production IDs, credentials or automatic enabling are included. No production merge, migration or deployment is performed by development/PR checks.

Live transport: LiveKit WebRTC (camera only), opaque per-capture rooms, publisher and subscriber grants issued by Aegis. Cloud is the initial production target; self-hosting needs its own network/revocation acceptance. Tokens alone do not revoke an established connection: expiring authorization leases and bounded server-side removal are required. No AI, telephony or LiveKit egress recording.

The same video-only MediaStream feeds MediaRecorder and WebRTC. Independent encrypted device persistence and authenticated, bounded 6 MiB resumable upload proxy use private Supabase TUS storage. Storage credentials/upload URLs never reach browsers. The existing image upload/PDF pipeline remains unchanged.

Pilot policy: maximum 120 seconds, 32 MiB, video-only MP4/WebM, retention 7 days; unsubmitted captures/upload recovery expire after 24 hours. Limits are snapshotted per capture. Server validates container, actual duration, dimensions, hash and absence of audio before playback. Metadata/audit remain; new video bytes expire. Devices may suspend camera/recording in background or on screen lock: never promise continuous recording after suspension.

Existing key custody wraps a random per-capture AES-256 device key with capture/company/site/guard/session identity. Only encrypted chunks and non-sensitive queue metadata persist in IndexedDB. Recovery requires authenticated ownership; decrypted keys live in memory only. Browser storage eviction/uninstall and recordings interrupted before a durable chunk cannot be recovered. Previous-shift captures cannot be attached to a different shift.

Separate permissions: shift_reports.live_view (plus shift_reports.view) and shift_reports.video_view (plus shift_reports.view and exports.view). Preview/read-only accounts cannot access either. Existing effective tenant context is mandatory; caller company/site/guard/session fields are ignored. Video reads are no-store and authenticated; live leases reauthorize, expire and are revoked by the monitor.

Activation, exact release dependencies, test evidence and the real Android/Chrome + iPhone/Safari ALD procedure are completed with the final candidate. Protected LiveKit connection/account setup is an Owner action; no new paid service is provisioned automatically.

References: https://docs.livekit.io/frontends/reference/tokens-grants/ ; https://docs.livekit.io/transport/media/publish/ ; https://supabase.com/docs/guides/storage/uploads/resumable-uploads ; https://webkit.org/blog/11353/mediarecorder-api/

## Free LiveKit Cloud Build connection

The Owner authorized the free Build plan only. No credit-card entry, paid plan, paid region pinning, Egress service or external recording is required. Create the Aegis Link project at https://cloud.livekit.io/ using the Owner's account and keep it on **Build ($0/month)**. As checked on 13 December 2026, Build includes 5,000 WebRTC participant minutes, 100 concurrent participants and 50 GB downstream traffic monthly, with hard quota limits. A two-minute one-guard/one-viewer test consumes approximately four participant minutes. Check the project's usage before each test series. Do not upgrade or enable a paid service without the Owner's cost approval.

Build does not provide the paid region-pinning feature. Do not promise EU-only media transit on Build. LiveKit carries the live video; recording is performed on the Guard device and uploaded privately to the existing storage. No audio, transcription, AI or cloud Egress recording is used.

Copy the project's WebSocket URL and server API credentials directly into the protected Backend service variables:

| Variable | Protected value / purpose |
| --- | --- |
| `LIVEKIT_URL` | Project `wss://…livekit.cloud` URL |
| `LIVEKIT_API_KEY` | Server API key, never a Guard/Dashboard build variable |
| `LIVEKIT_API_SECRET` | Server secret, entered directly in Railway; never chat or Git |
| `SUPABASE_SHIFT_VIDEO_BUCKET` | New dedicated private video bucket name |

Reuse existing `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and the existing questionnaire key-custody configuration. Do not replace or rotate those roots for this feature. Do not enable `LIVEKIT_ALLOW_SELF_HOSTED` for Cloud. Neither frontend receives any storage key, SFU API secret or resumable upload URL. Room names/participants use random identifiers, not company/site/guard names.

The Supabase bucket must be private, allow only `video/mp4` and `video/webm`, and permit at least 32 MiB for the pilot (no more than 50 MiB). Do not add anonymous/authenticated-browser bucket policies; all reads and uploads pass the authenticated Backend. Verify existing policies do not grant browser access to this bucket. Creating a bucket or changing production variables is a protected release action; the development PR does neither.

## Coordinated rollout and ALD activation

1. Complete all candidate checks. Preserve the current production baseline and take a protected recoverable logical backup before the additive migration. Existing operational source rows are not rewritten.
2. Deploy Backend first. The existing migration runner applies `2026-12-13-shift-report-video.sql` transactionally and records it once. It creates four new tables, ownership/audit constraints, indexes and two permissions; every company remains disabled by default. Keep the existing telephony/email/patrol configuration unchanged.
3. Enter protected variables and provision the private bucket as above; then run `node scripts/shift-video-readiness.cjs` inside the authenticated Backend shell. It verifies the migration marker, private bucket, read-only LiveKit API access, key wrap/open and ffprobe availability. It emits only booleans/safe codes and creates no room, capture or media. It cannot certify third-party storage policies; inspect those separately.
4. Deploy the coordinated Guard and Dashboard candidates after Backend readiness. Guard Pages builds the SHA-256-verified locally pinned LiveKit SDK and versions `reports.html`, `shift-video/client.js` and `shift-video/style.css`. The existing network-only service worker remains unchanged; verify the new report assets from the deployed Pages artifact.
5. In a protected database session, verify the real ALD site's company using the existing `sites → companies` relationship and verify the configuring Owner's user ID. Never substitute a guessed ID or seed one into a migration. Enable only that company with the following parameterized internal statement (the internal configuration is not exposed to company administrators):

```sql
INSERT INTO shift_report_video_policies
 (company_id, enabled, live_enabled, max_duration_seconds, max_bytes,
  retention_days, configured_by, reason)
VALUES ($1, true, true, 120, 33554432, 7, $2, 'Owner-authorized ALD phone pilot')
ON CONFLICT (company_id) DO UPDATE SET
 enabled=EXCLUDED.enabled, live_enabled=EXCLUDED.live_enabled,
 max_duration_seconds=EXCLUDED.max_duration_seconds, max_bytes=EXCLUDED.max_bytes,
 retention_days=EXCLUDED.retention_days, configured_by=EXCLUDED.configured_by,
 reason=EXCLUDED.reason, updated_at=now();
```

No other tenant is enabled. Subsequent customers use the same policy and implementation. Limits/retention are snapshotted for each new capture. Enabling does not replay earlier reports or create media.

6. Confirm authenticated Guard policy, separate Dashboard live/playback permissions and HTTPS browser camera capability before the Owner starts the camera. Supervisors/Operations Managers/Company Administrators receive the new view permissions through the additive role-permission seed; custom roles require explicit internal assignment. Preview Access is always denied. No real Panic or provider alert is part of the pilot.

Containment: disable the ALD company's video policy to stop new/live access, leaving reports/photos and authorized historical video reads intact until expiry. The live monitor removes rooms and viewers; failed external cleanup is retried and logged with safe codes. Reverting frontend deployments is safe with the additive schema retained. Do not drop the migration or delete captures/audit as rollback; retain the new Backend while active captures finish/expire. No change to existing incident/dispatch flows is needed.

## Device acceptance — Owner at ALD

Run the following on an actual Android/Chrome and iPhone/Safari, recording browser/OS versions and UTC test times. Synthetic desktop Chromium coverage does not replace these two physical tests.

| Step | Expected result |
| --- | --- |
| Open New Shift Report | No camera starts automatically; duration/size/retention visible |
| Select Ζωντανή εικόνα | Camera permission requested, no microphone request; preview + visible live/recording state |
| Supervisor opens Live | Correct site/guard/shift; live frames visible while the report is still being drafted |
| Stop | Camera stops; recorded file is queued independently |
| Submit text + a photo | Report succeeds even if video storage is temporarily unavailable; Dashboard says Βίντεο σε αναμονή |
| Restore connectivity | Authenticated upload resumes; one capture links to one report; playback works beside photo |
| Disable network while recording | Guard says Εγγραφή στη συσκευή · εκτός μετάδοσης; Dashboard shows interrupted/off-air; recording continues only while the device actually supplies frames |
| Reconnect while recording | New authorized connection; old connection cleanup cannot terminate it |
| Reload after stopping | Encrypted chunks recover only with the authenticated original owner/session context; upload resumes |
| Lock screen / switch app | Any camera suspension is shown as interrupted; never claim continued recording without frames |
| Foreign tenant / no permission / expired session | Separate live and stored playback requests rejected; closing/revoking viewers clears media |
| Existing reports/photos/PDF/Panic UI | Existing behavior preserved; do not press a real Panic button or dispatch notifications |

Stop at 120 seconds or 32 MiB, whichever occurs first. Confirm no audio track in stored media. The Backend validates genuine container, hash, duration and video-only streams before playback. Do not record identifiable bystanders for a technical test.

## Retention and recovery limits

Submitted video bytes expire seven days after capture; abandoned captures expire after 24 hours. Every five seconds the bounded worker processes at most two expired files, cancelling resumable uploads and removing objects. Metadata and immutable audit remain. Storage outages can delay physical deletion; expired video is immediately unavailable for authenticated playback and deletion is retried. Device chunks are cleared after confirmed upload or on a later authenticated queue cleanup after deadline; a powered-off or uninstalled device cannot be remotely purged by a PWA.

Camera permission denial, browser storage quota/eviction, interrupted recording before a durable chunk, device lock/background suspension and unsupported MediaRecorder must remain explicit limitations. Recovery needs the still-authorized guard/site/shift; old captures cannot be attached to a different shift. Do not promise background upload while Safari/Android suspends the PWA. An already authorized media stream depends on provider availability for server-side revocation; failed removals remain pending and retry, never reported as confirmed cleanup.

The body-worn camera is phase two. No external camera SDK, hardware dependency or additional operational notification is included here.


## Offline start correction (pre-pilot)

While the authenticated original shift is online, the Guard page reserves a `RECORD` capture with `prepare_only: true` and obtains its bound local-encryption key. This is a `PREPARED` reservation, audited as `CAPTURE_PREPARED`; it does not start a camera, recording, room or live session. The reservation expires at the earliest of the authenticated scheduled shift end, guard-access expiry and the existing 24-hour recovery limit. It is not a new escalation or shift rule. The key is imported as a non-extractable CryptoKey and retained only in that page's memory. Nothing containing the plaintext key is written to device storage.

When the guard explicitly selects recording while already offline, the prepared company/site/guard/session identity and current session token must still match, both the server-derived expiry and a monotonic deadline must remain valid, and an atomic IndexedDB claim must succeed. One prepared capture can be consumed only once across tabs. The camera records video only for at most 120 seconds from actual recorder start (or the remaining authorization lifetime, if shorter), at most 32 MiB. Preparation does not spend the recording-duration allowance. Device chunks remain AES-GCM encrypted with the full capture identity as AAD. Upload/report retries retain the original server capture ID and original shift binding; Backend access to a prepared capture rejects another shift, guard, site or company.

The existing unmerged video migration includes nullable preparation/observed-start metadata and the PREPARED state; no extra production migration is executed. Reservation time stays immutable. An online observed recording start has its own immutable timestamp; when an entire recording occurred offline, no authoritative source-start timestamp is fabricated. Actual validated media duration comes from ffprobe. Retention remains the existing snapshotted seven-day capture policy, and abandoned/unsubmitted recovery remains 24 hours. An unused prepared reservation is never reported as a live camera or an interrupted transmission.

A page reload, process eviction or a new shift cannot start a new offline capture without online preparation; there is no offline login or permission bypass. Availability is stated explicitly. Offline authorization cannot learn a remote revocation instantly; the bounded grant and local session fences limit recording, and every upload, key recovery and report binding is reauthorized by the Backend. Text and photos remain independently submittable when connectivity is available, even if video upload is unavailable. Reconnection does not automatically start a camera.

Readiness exits zero only when all five mandatory booleans are exactly true: migration, private video storage, LiveKit authentication, key custody and ffprobe. A missing migration returns exit 2 even when the remaining four checks pass. This read-only procedure performs no room, capture, upload or database mutation.
