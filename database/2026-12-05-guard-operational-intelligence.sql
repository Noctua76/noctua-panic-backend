-- Additive, UTC-only operational ledger. No source rows are rewritten/backfilled.
SET LOCAL lock_timeout = '5s';
CREATE TABLE guard_operational_runtime (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 last_success_at timestamptz, last_failure_at timestamptz, ambiguous_patrols integer NOT NULL DEFAULT 0, ambiguous_by_company jsonb NOT NULL DEFAULT '{}'::jsonb, work_backlog boolean NOT NULL DEFAULT false, last_work jsonb NOT NULL DEFAULT '{}'::jsonb
);
INSERT INTO guard_operational_runtime(singleton) VALUES(true);

CREATE TABLE guard_operational_history (
 id bigserial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 guard_id integer NOT NULL REFERENCES guards(id),
 site_id integer NOT NULL REFERENCES sites(id),
 session_id integer REFERENCES guard_sessions(id),
 guard_name text NOT NULL, site_name text NOT NULL,
 operational_state text NOT NULL CHECK(operational_state IN ('on_duty','no_duty','attention','critical')),
 severity text NOT NULL CHECK(severity IN ('normal','attention','critical')),
 reason_code text NOT NULL, description text NOT NULL,
 source_type text NOT NULL CHECK(source_type IN ('incident','session','patrol')),
 source_key text NOT NULL CHECK(length(source_key) <= 300),
 incident_id bigint REFERENCES incidents(id),
 source_started_at timestamptz, source_start_basis text,
 source_ended_at timestamptz, source_end_basis text,
 source_start_captured_at timestamptz, source_end_captured_at timestamptz,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 ended_at timestamptz, resolution_reason text,
 acknowledged_by integer REFERENCES users(id), acknowledged_at timestamptz,
 UNIQUE(company_id,id),
 CHECK(ended_at IS NULL OR ended_at>=started_at),
 CHECK((ended_at IS NULL)=(resolution_reason IS NULL)),
 CHECK((acknowledged_by IS NULL)=(acknowledged_at IS NULL))
);
CREATE UNIQUE INDEX guard_ops_open_source ON guard_operational_history(company_id,guard_id,source_type,source_key,reason_code) WHERE ended_at IS NULL;
CREATE INDEX guard_ops_history_page ON guard_operational_history(company_id,started_at DESC,id DESC);
CREATE INDEX guard_ops_guard_history ON guard_operational_history(company_id,guard_id,started_at DESC,id DESC);
CREATE INDEX guard_ops_source_lookup ON guard_operational_history(company_id,guard_id,source_type,source_key);
CREATE INDEX guard_ops_active ON guard_operational_history(company_id,guard_id,severity) WHERE ended_at IS NULL;
CREATE TABLE guard_operational_actions (
 id bigserial PRIMARY KEY, company_id integer NOT NULL,
 history_id bigint NOT NULL, actor_user_id integer REFERENCES users(id),
 actor_name text, action text NOT NULL CHECK(action IN ('started','completed','acknowledged','note','duty_changed')),
 at timestamptz NOT NULL DEFAULT clock_timestamp(), note text CHECK(length(note)<=2000),
 state text, request_key uuid,
 FOREIGN KEY(company_id,history_id) REFERENCES guard_operational_history(company_id,id),
 UNIQUE(company_id,actor_user_id,request_key)
);
CREATE INDEX guard_ops_actions_page ON guard_operational_actions(company_id,history_id,id DESC);
CREATE TABLE guard_operational_patrol_observations (
 company_id integer NOT NULL, source_key text NOT NULL,
 guard_id integer NOT NULL REFERENCES guards(id), site_id integer NOT NULL REFERENCES sites(id),
 session_id integer NOT NULL REFERENCES guard_sessions(id),
 schedule_id bigint, schedule_type text NOT NULL, random_occurrence_id bigint,
 scheduled_at timestamptz NOT NULL, missed_at timestamptz NOT NULL,
 correction_key text NOT NULL,
 evaluation_priority smallint NOT NULL DEFAULT 1,
 next_evaluation_at timestamptz DEFAULT clock_timestamp(),
 last_evaluated_at timestamptz, terminal_at timestamptz,
 PRIMARY KEY(company_id,source_key)
);

CREATE INDEX guard_ops_due_observation ON guard_operational_patrol_observations(evaluation_priority,next_evaluation_at,company_id,source_key) WHERE next_evaluation_at IS NOT NULL;
CREATE INDEX guard_ops_correction_observation ON guard_operational_patrol_observations(company_id,site_id,correction_key);
CREATE INDEX guard_ops_schedule_observation ON guard_operational_patrol_observations(company_id,site_id,schedule_id);

CREATE FUNCTION guard_ops_immutable_action() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'OPERATIONAL_ACTIONS_IMMUTABLE'; END $$;
CREATE TRIGGER guard_ops_actions_immutable BEFORE UPDATE OR DELETE ON guard_operational_actions FOR EACH ROW EXECUTE FUNCTION guard_ops_immutable_action();
CREATE FUNCTION guard_ops_history_integrity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'OPERATIONAL_HISTORY_IMMUTABLE'; END IF;
 IF (NEW.company_id,NEW.guard_id,NEW.site_id,NEW.session_id,NEW.guard_name,NEW.site_name,NEW.operational_state,NEW.severity,NEW.reason_code,NEW.description,NEW.source_type,NEW.source_key,NEW.incident_id,NEW.source_started_at,NEW.source_start_basis,NEW.source_start_captured_at,NEW.started_at,NEW.observed_at)
 IS DISTINCT FROM (OLD.company_id,OLD.guard_id,OLD.site_id,OLD.session_id,OLD.guard_name,OLD.site_name,OLD.operational_state,OLD.severity,OLD.reason_code,OLD.description,OLD.source_type,OLD.source_key,OLD.incident_id,OLD.source_started_at,OLD.source_start_basis,OLD.source_start_captured_at,OLD.started_at,OLD.observed_at)
 OR (OLD.ended_at IS NOT NULL AND (NEW.ended_at,NEW.resolution_reason,NEW.source_ended_at,NEW.source_end_basis,NEW.source_end_captured_at) IS DISTINCT FROM (OLD.ended_at,OLD.resolution_reason,OLD.source_ended_at,OLD.source_end_basis,OLD.source_end_captured_at))
 OR (OLD.acknowledged_at IS NOT NULL AND (NEW.acknowledged_at,NEW.acknowledged_by) IS DISTINCT FROM (OLD.acknowledged_at,OLD.acknowledged_by))
 THEN RAISE EXCEPTION 'OPERATIONAL_HISTORY_IMMUTABLE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_ops_history_integrity BEFORE UPDATE OR DELETE ON guard_operational_history FOR EACH ROW EXECUTE FUNCTION guard_ops_history_integrity();

CREATE FUNCTION guard_ops_apply(c integer,g integer,s integer,gs integer,kind text,source text,reason text,level text,detail text,active boolean,source_at timestamptz DEFAULT NULL,incident bigint DEFAULT NULL,closed_reason text DEFAULT 'source_recovered',captured timestamptz DEFAULT NULL,source_end timestamptz DEFAULT NULL,end_basis text DEFAULT NULL,start_basis text DEFAULT NULL) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE h guard_operational_history; guard_label text; site_label text; observed timestamptz:=clock_timestamp();
BEGIN
 -- One entity lock serializes concurrent reasons/actions without a platform-wide lock.
 PERFORM pg_advisory_xact_lock(c,g);
 SELECT full_name INTO guard_label FROM guards WHERE id=g AND company_id=c AND access_mode='standard';
 SELECT name INTO site_label FROM sites WHERE id=s AND company_id=c;
 IF guard_label IS NULL OR site_label IS NULL THEN RETURN NULL; END IF;
 IF gs IS NOT NULL AND NOT EXISTS(SELECT 1 FROM guard_sessions WHERE id=gs AND guard_id=g AND site_id=s) THEN RETURN NULL; END IF;
 SELECT * INTO h FROM guard_operational_history WHERE company_id=c AND guard_id=g AND source_type=kind AND source_key=source AND reason_code=reason AND ended_at IS NULL FOR UPDATE;
 IF active AND h.id IS NULL THEN
  INSERT INTO guard_operational_history(company_id,guard_id,site_id,session_id,guard_name,site_name,operational_state,severity,reason_code,description,source_type,source_key,incident_id,source_started_at,source_start_basis,source_start_captured_at,started_at,observed_at)
  VALUES(c,g,s,gs,guard_label,site_label,CASE WHEN level='normal' THEN 'on_duty' ELSE level END,level,reason,detail,kind,source,incident,source_at,start_basis,captured,observed,observed) RETURNING * INTO h;
  INSERT INTO guard_operational_actions(company_id,history_id,action,state) VALUES(c,h.id,'started',h.operational_state);
 ELSIF NOT active AND h.id IS NOT NULL THEN
  UPDATE guard_operational_history SET ended_at=GREATEST(started_at,observed),resolution_reason=closed_reason,source_ended_at=source_end,source_end_basis=end_basis,source_end_captured_at=captured WHERE id=h.id;
  INSERT INTO guard_operational_actions(company_id,history_id,action,note,state) VALUES(c,h.id,'completed',closed_reason,CASE WHEN kind='session' THEN 'no_duty' ELSE level END);
 END IF;
 RETURN h.id;
END $$;

CREATE FUNCTION guard_ops_source_utc(value text,tz text) RETURNS timestamptz LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
 IF value IS NULL THEN RETURN NULL; END IF;
 IF value ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN RETURN value::timestamptz; END IF;
 RETURN value::timestamp AT TIME ZONE tz;
END $$;

-- Transactional outbox: no operational-ledger locks or source queries on Panic,
-- login/logout or QR completion. Source transaction only appends a small receipt.
CREATE TABLE guard_operational_source_events (
 id bigserial PRIMARY KEY, source_type text NOT NULL CHECK(source_type IN ('incident','session','patrol','correction','schedule')),
 payload jsonb NOT NULL, captured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 processed_at timestamptz
);
CREATE INDEX guard_ops_pending_source ON guard_operational_source_events(source_type,id) WHERE processed_at IS NULL;
CREATE INDEX guard_ops_capture_lookup ON guard_operational_source_events(source_type,(payload->>'id'),captured_at);
CREATE FUNCTION guard_ops_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO guard_operational_source_events(source_type,payload)
 SELECT TG_ARGV[0],jsonb_object_agg(key,value) FROM jsonb_each(to_jsonb(NEW))
 WHERE key=ANY(CASE TG_ARGV[0]
 WHEN 'incident' THEN ARRAY['id','company_id','site_id','guard_ref','guard_session_id','trigger_time','resolved_time','status']
 WHEN 'correction' THEN ARRAY['id','company_id','site_id','occurrence_key','field_name','corrected_value','corrected_at']
 WHEN 'schedule' THEN ARRAY['id','site_id','active']
 WHEN 'session' THEN ARRAY['id','guard_id','site_id','login_time','logout_time']
 ELSE ARRAY['id','site_id','guard_id','session_id','schedule_id','schedule_type','scheduled_at','random_occurrence_id','completion_status','patrol_time'] END);
 RETURN NEW;
END $$;
CREATE TRIGGER guard_ops_incident_source AFTER INSERT OR UPDATE OF status ON incidents FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('incident');
CREATE TRIGGER guard_ops_session_source AFTER INSERT OR UPDATE OF logout_time ON guard_sessions FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('session');
CREATE TRIGGER guard_ops_patrol_source AFTER INSERT ON patrol_logs FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('patrol');

CREATE TRIGGER guard_ops_correction_source AFTER INSERT ON patrol_corrections FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('correction');
CREATE TRIGGER guard_ops_schedule_source AFTER UPDATE OF active ON patrol_schedules FOR EACH ROW WHEN (OLD.active IS DISTINCT FROM NEW.active) EXECUTE FUNCTION guard_ops_enqueue('schedule');

REVOKE ALL ON FUNCTION guard_ops_apply(integer,integer,integer,integer,text,text,text,text,text,boolean,timestamptz,bigint,text,timestamptz,timestamptz,text,text) FROM PUBLIC;

CREATE FUNCTION guard_ops_receipt_integrity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'OPERATIONAL_RECEIPT_IMMUTABLE'; END IF;
 IF (NEW.id,NEW.source_type,NEW.payload,NEW.captured_at) IS DISTINCT FROM (OLD.id,OLD.source_type,OLD.payload,OLD.captured_at)
 OR (OLD.processed_at IS NOT NULL AND NEW.processed_at IS DISTINCT FROM OLD.processed_at)
 THEN RAISE EXCEPTION 'OPERATIONAL_RECEIPT_IMMUTABLE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_ops_receipt_integrity BEFORE UPDATE OR DELETE ON guard_operational_source_events FOR EACH ROW EXECUTE FUNCTION guard_ops_receipt_integrity();
