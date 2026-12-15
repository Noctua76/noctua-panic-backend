-- Existing media is protected. Only NEW, explicitly versioned captures use 24h READY retention.
ALTER TABLE shift_report_video_policies ADD COLUMN audio_enabled boolean NOT NULL DEFAULT false, ADD COLUMN voice_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE shift_report_video_captures
 ADD COLUMN retention_version smallint NOT NULL DEFAULT 1 CHECK(retention_version IN (1,2)),
 ADD COLUMN deletion_hold boolean NOT NULL DEFAULT true,
 ADD COLUMN physically_deleted_at timestamptz,
 ADD COLUMN cleanup_claim uuid,
 ADD COLUMN cleanup_claim_until timestamptz,
 ADD COLUMN cleanup_retry_at timestamptz,
 ADD COLUMN cleanup_attempts integer NOT NULL DEFAULT 0,
 ADD COLUMN voice_allowed boolean NOT NULL DEFAULT false,
 ADD COLUMN voice_lease_id uuid REFERENCES shift_report_video_leases(id),
 ADD COLUMN voice_until timestamptz,
 ADD COLUMN voice_user_id integer REFERENCES users(id),
 ADD COLUMN voice_user_name text,
 ADD COLUMN voice_grant_pending boolean NOT NULL DEFAULT false,
 ADD COLUMN voice_cleanup_pending boolean NOT NULL DEFAULT false,
 ADD COLUMN audio_allowed boolean NOT NULL DEFAULT false,
 ADD COLUMN audio_requested boolean NOT NULL DEFAULT false,
 ADD COLUMN has_audio boolean,
 ADD COLUMN live_confirmed_at timestamptz,
 ADD COLUMN first_viewed_at timestamptz,
 ADD COLUMN first_viewed_by integer REFERENCES users(id),
 ADD COLUMN first_viewed_lease uuid,
 ADD COLUMN inbox_open boolean NOT NULL DEFAULT true;
ALTER TABLE shift_report_video_leases ADD COLUMN receipt_hash text;
ALTER TABLE shift_report_video_captures DROP CONSTRAINT shift_report_video_captures_report_id_key;
CREATE INDEX shift_video_report_idx ON shift_report_video_captures(company_id,report_id,id) WHERE report_id IS NOT NULL;
DROP INDEX shift_video_cleanup_idx;
ALTER TABLE shift_report_video_captures DROP COLUMN cleanup_due_at;
ALTER TABLE shift_report_video_captures ADD COLUMN cleanup_due_at timestamptz GENERATED ALWAYS AS
 (CASE WHEN deletion_hold THEN 'infinity'::timestamptz
       WHEN ready_at IS NOT NULL THEN expires_at ELSE LEAST(expires_at,upload_deadline) END) STORED;
CREATE INDEX shift_video_cleanup_idx ON shift_report_video_captures(cleanup_due_at,id)
 WHERE NOT deletion_hold AND physically_deleted_at IS NULL;
UPDATE shift_report_video_captures v SET inbox_open=false FROM guard_shift_reports r
 WHERE r.id=v.report_id AND r.company_id=v.company_id AND r.status='ACKNOWLEDGED';
CREATE INDEX shift_video_pending_inbox_idx ON shift_report_video_captures(company_id,id) WHERE mode='LIVE' AND inbox_open;

ALTER TABLE shift_report_video_audit DROP CONSTRAINT shift_report_video_audit_event_type_check;
ALTER TABLE shift_report_video_audit ADD CONSTRAINT shift_report_video_audit_event_type_check CHECK(event_type IN
 ('CAPTURE_PREPARED','CAPTURE_STARTED','CAPTURE_STOPPED','CAPTURE_INTERRUPTED','LIVE_ACCESS','LIVE_ACCESS_ENDED',
  'REPORT_LINKED','UPLOAD_READY','UPLOAD_REJECTED','VIDEO_PLAYBACK','VIDEO_EXPIRED','FIRST_LIVE_VIEW','VIDEO_DOWNLOAD','DELETE_RETRY','TALK_GRANTED','TALK_ENDED'));

CREATE OR REPLACE FUNCTION protect_shift_video_ownership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND OLD.ready_at IS NULL AND NEW.ready_at IS NOT NULL AND NEW.retention_version=2 THEN NEW.expires_at=NEW.ready_at+interval '24 hours'; END IF;
 IF TG_OP='UPDATE' AND (NEW.id,NEW.client_capture_id,NEW.company_id,NEW.site_id,NEW.guard_id,NEW.session_id,NEW.started_at,NEW.prepared_until,NEW.storage_path,NEW.local_key_envelope,NEW.max_duration_seconds,NEW.max_bytes,NEW.upload_deadline,NEW.retention_version,NEW.audio_allowed,NEW.voice_allowed)
 IS DISTINCT FROM (OLD.id,OLD.client_capture_id,OLD.company_id,OLD.site_id,OLD.guard_id,OLD.session_id,OLD.started_at,OLD.prepared_until,OLD.storage_path,OLD.local_key_envelope,OLD.max_duration_seconds,OLD.max_bytes,OLD.upload_deadline,OLD.retention_version,OLD.audio_allowed,OLD.voice_allowed) THEN RAISE EXCEPTION 'VIDEO_OWNERSHIP_IMMUTABLE'; END IF;
 IF TG_OP='UPDATE' AND NEW.expires_at IS DISTINCT FROM OLD.expires_at AND NOT
 (OLD.retention_version=2 AND OLD.ready_at IS NULL AND NEW.ready_at IS NOT NULL AND NEW.storage_state='READY' AND NEW.expires_at=NEW.ready_at+interval '24 hours') THEN RAISE EXCEPTION 'VIDEO_EXPIRY_IMMUTABLE'; END IF;
 IF NEW.retention_version=2 AND NEW.ready_at IS NOT NULL AND NEW.expires_at<>NEW.ready_at+interval '24 hours' THEN RAISE EXCEPTION 'VIDEO_RETENTION_INVALID'; END IF;
 IF NEW.audio_requested AND NOT NEW.audio_allowed THEN RAISE EXCEPTION 'VIDEO_AUDIO_NOT_ALLOWED'; END IF;
 IF TG_OP='UPDATE' AND OLD.audio_requested AND NOT NEW.audio_requested THEN RAISE EXCEPTION 'VIDEO_AUDIO_CONSENT_IMMUTABLE'; END IF;
 IF TG_OP='UPDATE' AND OLD.live_confirmed_at IS NOT NULL AND NEW.live_confirmed_at IS DISTINCT FROM OLD.live_confirmed_at THEN RAISE EXCEPTION 'VIDEO_LIVE_CONFIRMATION_IMMUTABLE'; END IF;
 IF TG_OP='UPDATE' AND OLD.first_viewed_at IS NOT NULL AND
 (NEW.first_viewed_at,NEW.first_viewed_by,NEW.first_viewed_lease) IS DISTINCT FROM
 (OLD.first_viewed_at,OLD.first_viewed_by,OLD.first_viewed_lease) THEN RAISE EXCEPTION 'VIDEO_FIRST_VIEW_IMMUTABLE'; END IF;
 IF (NEW.first_viewed_at IS NULL)<>(NEW.first_viewed_by IS NULL) THEN RAISE EXCEPTION 'VIDEO_FIRST_VIEW_INVALID'; END IF;
 IF TG_OP='INSERT' AND NOT EXISTS(SELECT 1 FROM guard_sessions gs JOIN guards g ON g.id=gs.guard_id JOIN sites s ON s.id=gs.site_id JOIN sites assigned ON assigned.id=g.site_id WHERE gs.id=NEW.session_id AND gs.guard_id=NEW.guard_id AND gs.site_id=NEW.site_id AND s.company_id=NEW.company_id AND assigned.company_id=NEW.company_id AND assigned.id=s.id AND s.status='active' AND gs.logout_time IS NULL) THEN RAISE EXCEPTION 'VIDEO_OWNERSHIP_INVALID'; END IF;
 IF TG_OP='UPDATE' AND OLD.recording_started_at IS NOT NULL AND NEW.recording_started_at IS DISTINCT FROM OLD.recording_started_at THEN RAISE EXCEPTION 'VIDEO_START_IMMUTABLE'; END IF;
 IF TG_OP='UPDATE' AND OLD.report_id IS NOT NULL AND (NEW.report_id,NEW.report_submission_digest) IS DISTINCT FROM (OLD.report_id,OLD.report_submission_digest) THEN RAISE EXCEPTION 'VIDEO_REPORT_IMMUTABLE'; END IF;
 IF NEW.report_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM guard_shift_reports r WHERE r.id=NEW.report_id AND r.company_id=NEW.company_id AND r.site_id=NEW.site_id AND r.guard_id=NEW.guard_id AND r.session_id=NEW.session_id) THEN RAISE EXCEPTION 'VIDEO_REPORT_OWNERSHIP_INVALID'; END IF;
 IF TG_OP='UPDATE' AND OLD.ready_at IS NOT NULL AND (NEW.file_size,NEW.file_sha256,NEW.duration_seconds,NEW.mime_type,NEW.ready_at,NEW.has_audio) IS DISTINCT FROM (OLD.file_size,OLD.file_sha256,OLD.duration_seconds,OLD.mime_type,OLD.ready_at,OLD.has_audio) THEN RAISE EXCEPTION 'VIDEO_CONTENT_IMMUTABLE'; END IF;
 IF NEW.voice_lease_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM shift_report_video_leases l WHERE l.id=NEW.voice_lease_id AND l.capture_id=NEW.id AND l.company_id=NEW.company_id AND l.user_id=NEW.voice_user_id) THEN RAISE EXCEPTION 'VIDEO_VOICE_TENANT_MISMATCH'; END IF;
 NEW.inbox_open=NOT EXISTS(SELECT 1 FROM guard_shift_reports r WHERE r.id=NEW.report_id AND r.company_id=NEW.company_id AND r.status='ACKNOWLEDGED');
 RETURN NEW;
END $$;

-- Notification is a commit-time refresh HINT, never the source of truth. No private payload.
CREATE FUNCTION notify_shift_video_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR (NEW.recording_state,NEW.connection_state,NEW.report_id,NEW.first_viewed_at,NEW.live_confirmed_at,NEW.inbox_open,NEW.voice_lease_id,NEW.voice_cleanup_pending)
 IS DISTINCT FROM (OLD.recording_state,OLD.connection_state,OLD.report_id,OLD.first_viewed_at,OLD.live_confirmed_at,OLD.inbox_open,OLD.voice_lease_id,OLD.voice_cleanup_pending) THEN
  PERFORM pg_notify('aegis_shift_video_inbox',NEW.company_id::text);
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER shift_video_inbox_changed AFTER INSERT OR UPDATE ON shift_report_video_captures FOR EACH ROW EXECUTE FUNCTION notify_shift_video_inbox();
CREATE FUNCTION acknowledge_shift_video_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status='ACKNOWLEDGED' AND OLD.status IS DISTINCT FROM NEW.status THEN
  UPDATE shift_report_video_captures SET inbox_open=false WHERE report_id=NEW.id AND company_id=NEW.company_id;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER shift_video_report_ack AFTER UPDATE OF status ON guard_shift_reports FOR EACH ROW EXECUTE FUNCTION acknowledge_shift_video_inbox();

CREATE INDEX shift_video_voice_cleanup_idx ON shift_report_video_captures(voice_until,id) WHERE voice_lease_id IS NOT NULL;
INSERT INTO dashboard_permissions(code,name,category) VALUES('shift_reports.live_talk','Speak in live Shift Report video','Shift Reports') ON CONFLICT(code) DO NOTHING;
INSERT INTO dashboard_role_permissions(role_id,permission_id) SELECT r.id,p.id FROM dashboard_roles r CROSS JOIN dashboard_permissions p WHERE r.code IN ('company_administrator','operations_manager','supervisor','system_owner') AND p.code='shift_reports.live_talk' ON CONFLICT DO NOTHING;
