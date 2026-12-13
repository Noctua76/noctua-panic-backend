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
