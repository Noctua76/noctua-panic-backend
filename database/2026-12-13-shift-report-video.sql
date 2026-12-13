-- Additive, default-off, tenant-owned video capture and durable audit. No production IDs.
CREATE TABLE shift_report_video_policies (
 company_id integer PRIMARY KEY REFERENCES companies(id),
 enabled boolean NOT NULL DEFAULT false,
 live_enabled boolean NOT NULL DEFAULT true,
 max_duration_seconds integer NOT NULL DEFAULT 120 CHECK(max_duration_seconds BETWEEN 10 AND 300),
 max_bytes integer NOT NULL DEFAULT 33554432 CHECK(max_bytes BETWEEN 1048576 AND 52428800),
 retention_days integer NOT NULL DEFAULT 7 CHECK(retention_days BETWEEN 1 AND 30),
 configured_by integer REFERENCES users(id),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 500),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE shift_report_video_captures (
 id uuid PRIMARY KEY,
 client_capture_id uuid NOT NULL,
 company_id integer NOT NULL REFERENCES companies(id),
 site_id integer NOT NULL REFERENCES sites(id),
 guard_id integer NOT NULL REFERENCES guards(id),
 session_id integer NOT NULL REFERENCES guard_sessions(id),
 report_id bigint UNIQUE REFERENCES guard_shift_reports(id),
 report_submission_digest text,
 mode text NOT NULL CHECK(mode IN ('LIVE','RECORD')),
 live_room_id uuid NOT NULL DEFAULT gen_random_uuid(),
 recording_state text NOT NULL DEFAULT 'STARTING' CHECK(recording_state IN ('PREPARED','STARTING','RECORDING','STOPPED','INTERRUPTED')),
 connection_state text NOT NULL DEFAULT 'DISCONNECTED' CHECK(connection_state IN ('CONNECTED','DISCONNECTED')),
 last_state_seq integer NOT NULL DEFAULT 0 CHECK(last_state_seq>=0),
 last_heartbeat_at timestamptz,
 started_at timestamptz NOT NULL DEFAULT now(),
 -- Reservation time is distinct from observed camera start. Offline source start remains unknown.
 prepared_until timestamptz,
 recording_started_at timestamptz,
 stopped_at timestamptz,
 max_duration_seconds integer NOT NULL CHECK(max_duration_seconds BETWEEN 10 AND 300),
 max_bytes integer NOT NULL CHECK(max_bytes BETWEEN 1048576 AND 52428800),
 expires_at timestamptz NOT NULL,
 upload_deadline timestamptz NOT NULL DEFAULT now()+interval '24 hours',
 storage_path text NOT NULL UNIQUE,
 local_key_envelope jsonb NOT NULL,
 storage_state text NOT NULL DEFAULT 'PENDING' CHECK(storage_state IN ('PENDING','UPLOADING','VERIFYING','READY','FAILED','EXPIRED')),
 mime_type text CHECK(mime_type IN ('video/mp4','video/webm')),
 file_size bigint CHECK(file_size>0 AND file_size<=52428800),
 file_sha256 text CHECK(file_sha256 ~ '^[0-9a-f]{64}$'),
 duration_seconds double precision CHECK(duration_seconds>=0 AND duration_seconds<=300),
 uploaded_offset bigint NOT NULL DEFAULT 0 CHECK(uploaded_offset>=0),
 upload_url text,
 upload_operation_id uuid,
 upload_operation_until timestamptz,
 upload_created_at timestamptz,
 ready_at timestamptz,
 expired_at timestamptz,
 safe_error_code text,
 cleanup_due_at timestamptz GENERATED ALWAYS AS (CASE WHEN report_id IS NULL THEN LEAST(expires_at,upload_deadline) ELSE expires_at END) STORED,
 live_cleanup_pending boolean NOT NULL DEFAULT false,
 UNIQUE(company_id,guard_id,session_id,client_capture_id),
 CHECK(prepared_until IS NULL OR (mode='RECORD' AND prepared_until>started_at AND prepared_until<=upload_deadline)),
 CHECK(recording_state<>'PREPARED' OR (prepared_until IS NOT NULL AND recording_started_at IS NULL)),
 CHECK((report_id IS NULL)=(report_submission_digest IS NULL)),
 CHECK(file_size IS NULL OR (uploaded_offset<=file_size AND file_size<=max_bytes))
);
CREATE INDEX shift_video_current_idx ON shift_report_video_captures(company_id,started_at DESC) WHERE mode='LIVE' AND recording_state IN ('STARTING','RECORDING');
CREATE INDEX shift_video_owner_idx ON shift_report_video_captures(company_id,guard_id,site_id,started_at DESC) WHERE storage_state NOT IN ('READY','EXPIRED');
CREATE INDEX shift_video_cleanup_idx ON shift_report_video_captures(cleanup_due_at,id) WHERE storage_state<>'EXPIRED';
CREATE INDEX shift_video_live_cleanup_idx ON shift_report_video_captures(started_at,id) WHERE live_cleanup_pending OR recording_state IN ('STARTING','RECORDING');
CREATE TABLE shift_report_video_audit (
 id bigserial PRIMARY KEY,
 capture_id uuid NOT NULL REFERENCES shift_report_video_captures(id),
 company_id integer NOT NULL REFERENCES companies(id),
 event_type text NOT NULL CHECK(event_type IN ('CAPTURE_PREPARED','CAPTURE_STARTED','CAPTURE_STOPPED','CAPTURE_INTERRUPTED','LIVE_ACCESS','LIVE_ACCESS_ENDED','REPORT_LINKED','UPLOAD_READY','UPLOAD_REJECTED','VIDEO_PLAYBACK','VIDEO_EXPIRED')),
 actor_type text NOT NULL CHECK(actor_type IN ('GUARD','ADMIN','SYSTEM')),
 actor_id integer,
 operation_key text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(capture_id,event_type,operation_key)
);
CREATE INDEX shift_video_audit_company_idx ON shift_report_video_audit(company_id,created_at DESC);
CREATE TABLE shift_report_video_leases (
 id uuid PRIMARY KEY,
 capture_id uuid NOT NULL REFERENCES shift_report_video_captures(id),
 company_id integer NOT NULL REFERENCES companies(id),
 user_id integer NOT NULL REFERENCES users(id),
 admin_session_id integer NOT NULL REFERENCES admin_sessions(id),
 authorization_version integer NOT NULL,
 live_room_id uuid NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '15 seconds',
 created_at timestamptz NOT NULL DEFAULT now(),
 closed_at timestamptz,
 cleanup_pending boolean NOT NULL DEFAULT false
);
CREATE INDEX shift_video_lease_expiry_idx ON shift_report_video_leases(expires_at,id) WHERE closed_at IS NULL OR cleanup_pending;
CREATE FUNCTION protect_shift_video_ownership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND (NEW.id,NEW.client_capture_id,NEW.company_id,NEW.site_id,NEW.guard_id,NEW.session_id,NEW.started_at,NEW.prepared_until,NEW.storage_path,NEW.local_key_envelope,NEW.max_duration_seconds,NEW.max_bytes,NEW.expires_at,NEW.upload_deadline)
 IS DISTINCT FROM (OLD.id,OLD.client_capture_id,OLD.company_id,OLD.site_id,OLD.guard_id,OLD.session_id,OLD.started_at,OLD.prepared_until,OLD.storage_path,OLD.local_key_envelope,OLD.max_duration_seconds,OLD.max_bytes,OLD.expires_at,OLD.upload_deadline) THEN RAISE EXCEPTION 'VIDEO_OWNERSHIP_IMMUTABLE'; END IF;
 IF TG_OP='INSERT' AND NOT EXISTS(SELECT 1 FROM guard_sessions gs JOIN guards g ON g.id=gs.guard_id JOIN sites s ON s.id=gs.site_id JOIN sites assigned ON assigned.id=g.site_id WHERE gs.id=NEW.session_id AND gs.guard_id=NEW.guard_id AND gs.site_id=NEW.site_id AND s.company_id=NEW.company_id AND assigned.company_id=NEW.company_id AND assigned.id=s.id AND s.status='active' AND gs.logout_time IS NULL) THEN RAISE EXCEPTION 'VIDEO_OWNERSHIP_INVALID'; END IF;
 IF TG_OP='UPDATE' AND OLD.recording_started_at IS NOT NULL AND NEW.recording_started_at IS DISTINCT FROM OLD.recording_started_at THEN RAISE EXCEPTION 'VIDEO_START_IMMUTABLE'; END IF;
 IF TG_OP='UPDATE' AND OLD.report_id IS NOT NULL AND (NEW.report_id,NEW.report_submission_digest) IS DISTINCT FROM (OLD.report_id,OLD.report_submission_digest) THEN RAISE EXCEPTION 'VIDEO_REPORT_IMMUTABLE'; END IF;
 IF NEW.report_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM guard_shift_reports r WHERE r.id=NEW.report_id AND r.company_id=NEW.company_id AND r.site_id=NEW.site_id AND r.guard_id=NEW.guard_id AND r.session_id=NEW.session_id) THEN RAISE EXCEPTION 'VIDEO_REPORT_OWNERSHIP_INVALID'; END IF;
 IF TG_OP='UPDATE' AND OLD.storage_state='READY' AND (NEW.file_size,NEW.file_sha256,NEW.duration_seconds,NEW.mime_type,NEW.ready_at) IS DISTINCT FROM (OLD.file_size,OLD.file_sha256,OLD.duration_seconds,OLD.mime_type,OLD.ready_at) THEN RAISE EXCEPTION 'VIDEO_CONTENT_IMMUTABLE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER shift_video_ownership BEFORE INSERT OR UPDATE ON shift_report_video_captures FOR EACH ROW EXECUTE FUNCTION protect_shift_video_ownership();
CREATE FUNCTION protect_shift_video_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'VIDEO_AUDIT_IMMUTABLE'; END $$;
CREATE TRIGGER shift_video_audit_immutable BEFORE UPDATE OR DELETE ON shift_report_video_audit FOR EACH ROW EXECUTE FUNCTION protect_shift_video_audit();
CREATE FUNCTION check_shift_video_child_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM shift_report_video_captures c WHERE c.id=NEW.capture_id AND c.company_id=NEW.company_id) THEN RAISE EXCEPTION 'VIDEO_TENANT_MISMATCH'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER shift_video_audit_scope BEFORE INSERT ON shift_report_video_audit FOR EACH ROW EXECUTE FUNCTION check_shift_video_child_scope();
CREATE TRIGGER shift_video_lease_scope BEFORE INSERT OR UPDATE ON shift_report_video_leases FOR EACH ROW EXECUTE FUNCTION check_shift_video_child_scope();
INSERT INTO dashboard_permissions(code,name,category) VALUES
 ('shift_reports.live_view','View live Shift Report video','Shift Reports'),
 ('shift_reports.video_view','Play stored Shift Report video','Shift Reports') ON CONFLICT(code) DO NOTHING;
INSERT INTO dashboard_role_permissions(role_id,permission_id)
 SELECT r.id,p.id FROM dashboard_roles r CROSS JOIN dashboard_permissions p
 WHERE r.code IN ('company_administrator','operations_manager','supervisor','system_owner')
 AND p.code IN ('shift_reports.live_view','shift_reports.video_view') ON CONFLICT DO NOTHING;
