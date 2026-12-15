# NYRA incoming calls, media lifecycle and controlled voice

Review candidate only. No production migration/deployment/deletion or provider dispatch is authorized by implementation. Baselines: Backend bf81c69c200f71272bccd1d2110c56052b74bf97; Guard a95cf3091e0bb81bccce21fb47d7f5a6ccd225e3; Dashboard 8c0d2f5339ed31cd667e6af39f13c8b1bf6d270a (581).

## Sources of truth

| Fact | Authoritative source |
| --- | --- |
| Confirmed live | Owned capture, fresh Guard heartbeat plus LiveKit camera publisher check |
| First successful view | Native presented-frame callback + decoded inbound frames, authenticated lease challenge, corroborated LiveKit viewer membership and current publisher track SID; conditional first-write in PostgreSQL |
| Pending card | Persisted provider-confirmed live connection (never a camera reservation), capture row, exact report FK/digest, indexed `inbox_open` projection; existing report.status is the only acknowledgement |
| Report acknowledgement | Existing row-locked READ → ACKNOWLEDGED endpoint and immutable first administrator/time/event |
| Verified duration/audio | ffprobe of hash-verified private upload, never client claims |
| Ready/expiry | First successful verification `ready_at`; version2 `expires_at = ready_at + interval '24 hours'` |
| Physical deletion | Successful private remove followed by independently confirmed object absence; persisted deletion timestamp |
| Speaker | Capture-owned, expiring viewer lease, server permission checks, serialized provider grant/revoke |

The first-frame mechanism is authenticated client attestation corroborated by the SFU, not cryptographic proof of a remote display. A malicious authorized client can fabricate its decoder counters; button clicks, tokens and room joins alone cannot set first_viewed. First administrator/time is immutable, including reconnects and restarts.

## Inbox and delivery

New captures enter the inbox only after a provider-confirmed connection. Aborted camera permission/reservations do not invent live cards. Legacy report-linked captures without retained proof carry an explicit uncertainty label; no historical connection timestamp is fabricated.

GET `/shift-reports/video/inbox?after=<uuid>` returns at most50 pending captures, next cursor or null. No time cutoff or history scan. A complete indexed pending snapshot reconciles removals. The single Dashboard provider reads at most4 pages per existing5-second poll; very large pending backlogs continue on subsequent polls. Active cards sort first. Durable rows survive browser/server restarts; browser storage contains only per-user/company capture IDs and mute preference, never media/names/tokens. The current Guard form retains its existing one-capture recovery and exact report binding. The additive Backend contract accepts up to5 explicitly owned capture IDs for compatible clients and reconciles every associated card through the same report ACK.

PostgreSQL commit-time NOTIFY is a refresh hint; SSE contains only an empty refresh message, no private rows. One LISTEN connection/process, max200 streams, each stream closes after30s and reconnects through authentication. Every hinted data refresh reauthenticates and rechecks tenant/RBAC. Missed hints recover through the existing5-second authenticated poll. Dedicated video pool is bounded at4 connections (listener, voice command, two operational requests). No external broker or second business event ledger.

POST `/shift-reports/video/leases/:id/viewed` accepts a lease-bound challenge, presented frame, decoded count and camera SID. The server verifies lease/session/company/authorization version, active capture/room, participant and camera source. One conditional first-view update/audit. Independent captures retain independent ringing conditions.

## Audio

Dashboard asset `nyra-incoming-video-call.wav` is byte-identical to approved NYRA-Incoming-Video-Call.wav:617444bytes; SHA256 c0a34cac97ef57c0e9ef121c868bd630ea2c5e0cfd29c4d89e71f2aaaa946619. The7-second original contains ring groups at0s and5s. Whole-file playback starts every10s, giving unmodified audible groups every5s without overlap. Test Sound plays it once, preserves mute and shares the browser Web Lock with ringtone. Autoplay/asset failures remain visibly pending; no invented claim that the Owner's prior device/OS was the cause. Previous code used a single660Hz oscillator rather than the approved recording; it had no repeat lifecycle or diagnostic Test Sound. Physical audibility still requires ALD/browser/OS validation.

Guard microphone is default-off and requested only after explicit choice; separate camera-first and microphone permission requests permit video-only fallback. MP4/AAC and WebM/Opus audio are verified by ffprobe. Encrypted offline chunks keep the same owner/company/site/session binding. Old Guard captures do not advertise bidirectional voice and cannot receive a misleading talk control.

## Bidirectional voice

New policy `voice_enabled` defaults false. `shift_reports.live_talk` requires existing view/live permissions plus standard access; Preview is denied. Viewer tokens initially prohibit publishing. Explicit administrator action requests `getUserMedia({video:false,audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}})` and then claims the floor through POST `/shift-reports/video/leases/:id/talk`. Only MICROPHONE publishing is granted. No administrator camera or remote Guard microphone activation.

A PostgreSQL session advisory lock serializes provider commands AND durable floor changes per capture. No row transaction spans provider I/O. Failed/ambiguous revocation retains the floor and prevents another speaker. A grant pending at failure is contained by participant/token removal before hand-off; this rare containment may require that viewer to reconnect, while Guard video/recording and other viewers continue. DELETE the same talk endpoint releases publishing; viewer renewals extend the15-second floor. The5-second monitor rechecks expiry, authorization version, talk permission, policy, capture and viewer lease. Leaving/reconnecting stops local mic immediately; server recovery releases orphaned floors without Dashboard polling writes.

The Guard plays the supervisor voice on one audio element and sees the server-verified speaker name. MediaRecorder keeps one stable audio track, mixing the optional Guard microphone and the authorized supervisor stream alongside the camera. Neither the recording mix nor its decoded supervisor audio is republished. Both sides see recording notices. A voice-enabled live capture advertises the recording capability and must upload exactly one supported audio track. The Guard microphone remains opt-in, including when a supervisor speaks. An eligible capture can contain an audio track with silence before speech begins. Legacy clients remain eligible for the existing video features and cannot open a supervisor microphone via the updated contract. User-side acoustic echo and browser/device interruptions still require physical ALD validation.

## Retention and download

All captures existing at migration default retention_version1 and deletion_hold=true. Production read-only inventory:11 captures,3READY,3 private objects totaling14698016bytes; all3objects protected; no retrospective candidates/deletions authorized. Unknown legacy ready timestamps remain Unknown. New captures explicitly use version2 and no hold. Pre-ready expiry remains an internal abandonment deadline, and public readiness-based expiry is Unknown until verified READY. Orphan/incomplete upload cleanup uses the existing24-hour upload deadline, separately from READY retention.

The worker claims at most2 files/cycle with SKIP LOCKED,90-second claims and60-second retry. Expiry denies new playback/download independently of deletion success. Private proxy authorization is checked before and after bounded storage fetch; no public/signed URL is emitted. A bounded response authorized before expiry may finish; no new request is accepted after expiry. Download uses one authorized file per capture. Metadata/audit/report/photos survive deletion. An already downloaded file cannot be recalled remotely.

`node scripts/shift-video-retention-dry-run.cjs` performs BEGIN READ ONLY and aggregate inventory only. It has no execution/delete option. Never remove legacy holds without separate inventory review and approval. Individual PDF includes per-video mode, ready time, verified duration/audio, generation-time availability and expiry, with no storage paths/keys/URLs. No-video PDFs retain their prior content.

## Coordinated release (future approval required)

1. Verify/refresh protected logical backup and isolated restore; verify candidate SHAs and schema compatibility.
2. Apply registered additive migration exactly once before activating Backend. Existing source tables/history are not rewritten. Existing media holds are automatic.
3. Deploy Backend, verify health/config/auth/inbox/retention dry-run without media dispatch/deletion tests.
4. Deploy Guard then Dashboard; old clients retain existing APIs and video-only flows. New voice capability is capture-advertised and gated by company policy.
5. After Owner approval enable audio/voice ONLY for the verified Demo company, never inferred production IDs. ALD physical Android/Chrome, iPhone/Safari and two administrators determine final acceptance.

Prepared internal activation, NOT executed: transactionally resolve the unique active/pilot company named Aegis Link Demo Environment with tenant_type='demo' and an active ALD-001 site; require exactly1result; update its existing video policy only, configured_by from verified Owner user and an explicit pilot reason. Set audio_enabled/voice_enabled true only for that company. Do not change credentials, other tenants or subscription/notification settings.

Rollback: first disable new voice/audio policy and verify all speaker floors revoked (failed revocation must be contained); roll Dashboard and Guard back to their approved baselines, then Backend only after reviewing any pending version2/audio uploads. Prefer containment by feature policy while retaining the compatible verifier. A rollback to a verifier without audio support cannot complete pending audio uploads; preserve encrypted device queues and protect pending server objects until recovery. The migration normalizes first READY expiry for legacy writers too. Keep additive schema, protected media and immutable receipts. Old Backend cleanup sees legacy cleanup_due_at=infinity; new READY files retain their true24h expiry. Old Backend-created captures default legacy hold, intentionally fail-safe. Do not down-migrate/drop history. Do not restore an old database over new legitimate reports. Ambiguous grants can be contained by removing only their viewer participant. Review any existing >1capture/report before legacy client rollback; legacy endpoints select first video, new metadata arrays preserve all.
