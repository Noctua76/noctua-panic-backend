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
CREATE INDEX guard_ops_ownership_review ON guard_operational_history(id) WHERE ended_at IS NULL;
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

-- Durable incremental source discovery. Source-table keysets and per-schedule
-- slot cursors are distinct from assessment history and never imply prior UI state.
CREATE TABLE guard_operational_discovery_progress(stream text PRIMARY KEY,last_id bigint NOT NULL DEFAULT 0);
INSERT INTO guard_operational_discovery_progress(stream) VALUES('schedules'),('random'),('ownership');
CREATE TABLE guard_operational_discovery_jobs(
 schedule_id bigint PRIMARY KEY,company_id integer NOT NULL,site_id integer NOT NULL,point_id bigint,
 signature text NOT NULL,next_local_at timestamp,next_due_at timestamptz,last_discovered_at timestamptz
);
CREATE INDEX guard_ops_discovery_due ON guard_operational_discovery_jobs(next_due_at,schedule_id) WHERE next_due_at IS NOT NULL;
CREATE INDEX guard_ops_discovery_company ON guard_operational_discovery_jobs(company_id,schedule_id);
CREATE INDEX guard_ops_discovery_site ON guard_operational_discovery_jobs(site_id,schedule_id);
CREATE INDEX guard_ops_discovery_point ON guard_operational_discovery_jobs(point_id,schedule_id);
CREATE TABLE guard_operational_occurrences(
 id bigserial UNIQUE,company_id integer NOT NULL,source_key text NOT NULL,site_id integer NOT NULL,
 schedule_id bigint,schedule_type text NOT NULL,random_occurrence_id bigint,point_id bigint,
 local_at timestamp NOT NULL,timezone text NOT NULL,scheduled_at timestamptz NOT NULL,
 correction_key text NOT NULL,owner_count integer,coverage_limited boolean NOT NULL DEFAULT false,
 priority smallint NOT NULL DEFAULT 1,next_assessment_at timestamptz,last_assessed_at timestamptz,
 PRIMARY KEY(company_id,source_key)
);
CREATE INDEX guard_ops_occurrence_due ON guard_operational_occurrences(priority,next_assessment_at,id) WHERE next_assessment_at IS NOT NULL;
CREATE INDEX guard_ops_occurrence_site ON guard_operational_occurrences(site_id,local_at,id);
CREATE INDEX guard_ops_occurrence_company ON guard_operational_occurrences(company_id,local_at,id);
CREATE INDEX guard_ops_occurrence_schedule ON guard_operational_occurrences(schedule_id,local_at,id);
CREATE INDEX guard_ops_occurrence_point ON guard_operational_occurrences(point_id,local_at,id);
CREATE INDEX guard_ops_occurrence_correction ON guard_operational_occurrences(company_id,site_id,correction_key);
CREATE UNIQUE INDEX guard_ops_occurrence_random ON guard_operational_occurrences(random_occurrence_id) WHERE random_occurrence_id IS NOT NULL;
CREATE INDEX guard_ops_occurrence_slot ON guard_operational_occurrences(company_id,site_id,schedule_id,schedule_type,local_at);
CREATE TABLE guard_operational_coverage_totals(company_id integer PRIMARY KEY,ambiguous_patrols integer NOT NULL DEFAULT 0 CHECK(ambiguous_patrols>=0));
CREATE TABLE guard_operational_discovery_rescans(
 id bigserial PRIMARY KEY,event_key text UNIQUE NOT NULL,kind text NOT NULL,scope text NOT NULL,scope_id bigint NOT NULL,
 from_at timestamp NOT NULL DEFAULT '-infinity',to_at timestamp NOT NULL DEFAULT 'infinity',
 after_at timestamp NOT NULL DEFAULT '-infinity',after_id bigint NOT NULL DEFAULT 0,
 due_at timestamptz NOT NULL DEFAULT clock_timestamp(),completed_at timestamptz
);
CREATE INDEX guard_ops_rescan_due ON guard_operational_discovery_rescans(due_at,id) WHERE completed_at IS NULL;
-- Native range GiST needs no extension and bounds ownership lookups in history.
CREATE INDEX guard_ops_session_window ON guard_sessions USING gist(tsrange(scheduled_shift_start,GREATEST(scheduled_shift_start,scheduled_shift_end),'[)')) WHERE scheduled_shift_start IS NOT NULL AND scheduled_shift_end>scheduled_shift_start;
CREATE INDEX guard_ops_session_guard ON guard_sessions(guard_id,id);
CREATE INDEX guard_ops_log_slot ON patrol_logs(site_id,schedule_id,schedule_type,scheduled_at);
CREATE INDEX guard_ops_correction_scope ON patrol_corrections(company_id,site_id,occurrence_key,corrected_at DESC,id DESC);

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

-- Current ownership is derived only from the authoritative Guard -> Site -> Company
-- relationship. Historic ledger ownership is immutable and never moved to a new tenant.
CREATE FUNCTION guard_ops_owner_valid(c integer,g integer,s integer,gs integer,kind text,incident bigint DEFAULT NULL) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM guards guard JOIN sites owned ON owned.id=guard.site_id
 JOIN sites source ON source.id=s AND source.company_id=c
 WHERE guard.id=g AND owned.company_id=c AND guard.access_mode='standard'
 AND (gs IS NULL OR EXISTS(SELECT 1 FROM guard_sessions session WHERE session.id=gs AND session.guard_id=g AND session.site_id=s))
 AND (kind<>'incident' OR EXISTS(SELECT 1 FROM incidents i WHERE i.id=incident AND i.company_id=c AND i.site_id=s AND i.guard_ref=g AND i.guard_session_id IS NOT DISTINCT FROM gs)));
$$;

CREATE FUNCTION guard_ops_apply(c integer,g integer,s integer,gs integer,kind text,source text,reason text,level text,detail text,active boolean,source_at timestamptz DEFAULT NULL,incident bigint DEFAULT NULL,closed_reason text DEFAULT 'source_recovered',captured timestamptz DEFAULT NULL,source_end timestamptz DEFAULT NULL,end_basis text DEFAULT NULL,start_basis text DEFAULT NULL) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE h guard_operational_history; guard_label text; site_label text; observed timestamptz:=clock_timestamp();
BEGIN
 -- One entity lock serializes concurrent reasons/actions without a platform-wide lock.
 PERFORM pg_advisory_xact_lock(c,g);
 -- Row-share locks serialize assessment creation with assignment/site ownership
 -- changes. Closing an existing immutable attribution must remain possible after
 -- ownership disappears; closure never creates or transfers an assessment.
 IF active THEN
 PERFORM 1 FROM guards WHERE id=g FOR SHARE;
 PERFORM 1 FROM sites WHERE id IN (s,(SELECT site_id FROM guards WHERE id=g)) ORDER BY id FOR SHARE;
 IF gs IS NOT NULL THEN PERFORM 1 FROM guard_sessions WHERE id=gs FOR SHARE; END IF;
 IF NOT guard_ops_owner_valid(c,g,s,gs,kind,incident) THEN RETURN NULL; END IF;
 SELECT full_name INTO guard_label FROM guards WHERE id=g;
 SELECT COALESCE(name,'Unknown Site') INTO site_label FROM sites WHERE id=s;
 IF guard_label IS NULL OR site_label IS NULL THEN RETURN NULL; END IF;
 END IF;
 SELECT * INTO h FROM guard_operational_history WHERE company_id=c AND guard_id=g AND source_type=kind AND source_key=source AND reason_code=reason AND site_id=s AND session_id IS NOT DISTINCT FROM gs AND ended_at IS NULL FOR UPDATE;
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
 id bigserial PRIMARY KEY, source_type text NOT NULL CHECK(source_type IN ('incident','session','patrol','correction','schedule','random','point','company','interval','guard','site')),
 payload jsonb NOT NULL, captured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 processed_at timestamptz
);
CREATE INDEX guard_ops_pending_source ON guard_operational_source_events(source_type,id) WHERE processed_at IS NULL;
CREATE INDEX guard_ops_capture_lookup ON guard_operational_source_events(source_type,(payload->>'id'),captured_at);
-- Offset-bearing values are instants. Naive values need a verified writer basis.
-- Wall-clock physical events in a DST gap/fold are deliberately Unknown.
CREATE FUNCTION guard_ops_time_decode(value text,zone text,wall boolean DEFAULT false) RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
DECLARE instant timestamptz; local_value timestamp;
BEGIN
 IF value IS NULL THEN RETURN NULL; END IF;
 IF value ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN RETURN value::timestamptz; END IF;
 IF NULLIF(zone,'') IS NULL THEN RETURN NULL; END IF;
 local_value:=value::timestamp;instant:=local_value AT TIME ZONE zone;
 IF wall AND ((instant AT TIME ZONE zone)<>local_value OR EXISTS(
  SELECT 1 FROM generate_series(-4,4) n WHERE n<>0 AND (instant+n*INTERVAL '30 minutes') AT TIME ZONE zone=local_value
 )) THEN RETURN NULL; END IF;
 RETURN instant;
END $$;
-- Each real field change (including Unknown) is an indexed boundary. Unchanged
-- receipts do not make a lookup scan the entity's full receipt history.
CREATE INDEX guard_ops_clock_trigger_time ON guard_operational_source_events(source_type,(payload->>'id'),(payload->>'trigger_time'),id DESC) WHERE payload#>>'{_time,trigger_time,changed}'='true';
CREATE INDEX guard_ops_clock_resolved_time ON guard_operational_source_events(source_type,(payload->>'id'),(payload->>'resolved_time'),id DESC) WHERE payload#>>'{_time,resolved_time,changed}'='true';
CREATE INDEX guard_ops_clock_login_time ON guard_operational_source_events(source_type,(payload->>'id'),(payload->>'login_time'),id DESC) WHERE payload#>>'{_time,login_time,changed}'='true';
CREATE INDEX guard_ops_clock_logout_time ON guard_operational_source_events(source_type,(payload->>'id'),(payload->>'logout_time'),id DESC) WHERE payload#>>'{_time,logout_time,changed}'='true';
CREATE INDEX guard_ops_clock_patrol_time ON guard_operational_source_events(source_type,(payload->>'id'),(payload->>'patrol_time'),id DESC) WHERE payload#>>'{_time,patrol_time,changed}'='true';
CREATE FUNCTION guard_ops_source_time(kind text,field text,value text,source_id text,before_id bigint DEFAULT NULL) RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
DECLARE canonical text;
BEGIN
 IF value IS NULL THEN RETURN NULL; END IF;
 IF value ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN RETURN value::timestamptz; END IF;
 IF field<>ALL(ARRAY['trigger_time','resolved_time','login_time','logout_time','patrol_time']) THEN RETURN NULL; END IF;
 EXECUTE format('SELECT payload#>>%L FROM guard_operational_source_events WHERE source_type=$1 AND payload->>''id''=$2 AND payload->>%L=$3 AND payload#>>%L=''true'' %s ORDER BY id DESC LIMIT 1',
 '{_time,'||field||',utc}',field,'{_time,'||field||',changed}',CASE WHEN before_id IS NULL THEN '' ELSE 'AND id<=$4' END)
 INTO canonical USING kind,source_id,value,before_id;
 RETURN guard_ops_time_decode(canonical,NULL);
END $$;
CREATE FUNCTION guard_ops_payload_time(p jsonb,field text) RETURNS timestamptz LANGUAGE sql STABLE AS $$
 SELECT guard_ops_time_decode(COALESCE(p->'_time'->field->>'utc',CASE WHEN p->>field ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN p->>field END),NULL);
$$;
CREATE FUNCTION guard_ops_receipt_time(p jsonb,field text,kind text,receipt_id bigint) RETURNS timestamptz LANGUAGE sql STABLE AS $$
 SELECT COALESCE(guard_ops_payload_time(p,field),CASE WHEN p#>>ARRAY['_time',field,'changed']='false' THEN guard_ops_source_time(kind,field,p->>field,p->>'id',receipt_id) END);
$$;
CREATE FUNCTION guard_ops_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p jsonb:=to_jsonb(NEW); previous jsonb; times jsonb:='{}'; field text; fields text[]; zone text; basis text; instant timestamptz; changed boolean;
BEGIN
 IF TG_OP='UPDATE' THEN previous:=to_jsonb(OLD); END IF;
 fields:=CASE TG_ARGV[0] WHEN 'incident' THEN ARRAY['trigger_time','resolved_time'] WHEN 'session' THEN ARRAY['login_time','logout_time'] WHEN 'patrol' THEN ARRAY['patrol_time'] ELSE ARRAY[]::text[] END;
 FOREACH field IN ARRAY fields LOOP
  zone:=NULL;basis:='unknown';instant:=NULL;changed:=TG_OP='INSERT' OR p->field IS DISTINCT FROM previous->field;
  IF TG_ARGV[0] IN ('incident','patrol') AND changed THEN zone:=current_setting('TimeZone');basis:='database-session:'||zone;
  ELSIF TG_ARGV[0]='session' AND changed THEN
   zone:=NULLIF(current_setting('aegis.guard_'||CASE field WHEN 'login_time' THEN 'login' ELSE 'logout' END||'_basis',true),'');
   IF split_part(COALESCE(zone,''),'@',2)<>md5(current_query()) THEN zone:=NULL;ELSE zone:=split_part(zone,'@',1);END IF;
   IF zone='database-session' THEN zone:=current_setting('TimeZone');basis:='database-session:'||zone;
   ELSIF zone='Europe/Athens' THEN basis:='writer-wall:Europe/Athens';ELSE zone:=NULL; END IF;
  END IF;
  IF changed THEN instant:=guard_ops_time_decode(p->>field,zone,TG_ARGV[0]='session' AND basis='writer-wall:Europe/Athens');
  END IF;
  IF p->>field ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN basis:='explicit-offset'; END IF;
  times:=times||jsonb_build_object(field,jsonb_build_object('changed',changed,'utc',instant,'basis',CASE WHEN instant IS NULL THEN 'unknown' ELSE basis END));
 END LOOP;
 INSERT INTO guard_operational_source_events(source_type,payload)
 SELECT TG_ARGV[0],jsonb_object_agg(key,value)||CASE WHEN cardinality(fields)>0 THEN jsonb_build_object('_time',times) ELSE '{}'::jsonb END||CASE WHEN TG_ARGV[0]='guard' AND TG_OP='UPDATE' THEN jsonb_build_object('_previous_site_id',previous->'site_id') ELSE '{}'::jsonb END||CASE WHEN TG_ARGV[0]='session' THEN jsonb_build_object('_ownership_changed',TG_OP='INSERT' OR (to_jsonb(OLD)->'scheduled_shift_start',to_jsonb(OLD)->'scheduled_shift_end',to_jsonb(OLD)->'site_id',to_jsonb(OLD)->'guard_id') IS DISTINCT FROM (to_jsonb(NEW)->'scheduled_shift_start',to_jsonb(NEW)->'scheduled_shift_end',to_jsonb(NEW)->'site_id',to_jsonb(NEW)->'guard_id'),'_previous_window',CASE WHEN TG_OP='UPDATE' THEN jsonb_build_object('site_id',to_jsonb(OLD)->'site_id','scheduled_shift_start',to_jsonb(OLD)->'scheduled_shift_start','scheduled_shift_end',to_jsonb(OLD)->'scheduled_shift_end') ELSE NULL END) ELSE '{}'::jsonb END FROM jsonb_each(to_jsonb(NEW))
 WHERE key=ANY(CASE TG_ARGV[0]
 WHEN 'incident' THEN ARRAY['id','company_id','site_id','guard_ref','guard_session_id','trigger_time','resolved_time','status']
 WHEN 'correction' THEN ARRAY['id','company_id','site_id','occurrence_key','field_name','corrected_value','corrected_at']
 WHEN 'schedule' THEN ARRAY['id','site_id','active']
 WHEN 'random' THEN ARRAY['id','company_id','site_id']
 WHEN 'point' THEN ARRAY['id','active']
 WHEN 'company' THEN ARRAY['id','timezone']
 WHEN 'interval' THEN ARRAY['id','company_id','started_at','ended_at']
 WHEN 'guard' THEN ARRAY['id','site_id','access_mode']
 WHEN 'site' THEN ARRAY['id','company_id']
 WHEN 'session' THEN ARRAY['id','guard_id','site_id','login_time','logout_time','scheduled_shift_start','scheduled_shift_end']
 ELSE ARRAY['id','site_id','guard_id','session_id','schedule_id','schedule_type','scheduled_at','random_occurrence_id','completion_status','patrol_time'] END);
 RETURN NEW;
END $$;
CREATE TRIGGER guard_ops_incident_source AFTER INSERT OR UPDATE OF status,guard_ref,guard_session_id,site_id,company_id ON incidents FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('incident');
CREATE TRIGGER guard_ops_session_source AFTER INSERT OR UPDATE OF logout_time,scheduled_shift_start,scheduled_shift_end,site_id,guard_id ON guard_sessions FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('session');
CREATE TRIGGER guard_ops_patrol_source AFTER INSERT ON patrol_logs FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('patrol');

CREATE TRIGGER guard_ops_correction_source AFTER INSERT ON patrol_corrections FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('correction');
CREATE TRIGGER guard_ops_schedule_source AFTER INSERT OR UPDATE OF active,start_time,interval_hours,scheduled_date,scheduled_time,schedule_type,site_id,patrol_point_id,created_at ON patrol_schedules FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('schedule');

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

CREATE TRIGGER guard_ops_random_discovery AFTER INSERT ON random_patrol_occurrences FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('random');
CREATE TRIGGER guard_ops_point_discovery AFTER UPDATE OF active ON patrol_points FOR EACH ROW WHEN (OLD.active IS DISTINCT FROM NEW.active) EXECUTE FUNCTION guard_ops_enqueue('point');
CREATE TRIGGER guard_ops_company_discovery AFTER UPDATE OF timezone ON companies FOR EACH ROW WHEN (OLD.timezone IS DISTINCT FROM NEW.timezone) EXECUTE FUNCTION guard_ops_enqueue('company');
CREATE TRIGGER guard_ops_interval_discovery AFTER INSERT OR UPDATE ON company_inactive_intervals FOR EACH ROW EXECUTE FUNCTION guard_ops_enqueue('interval');
CREATE TRIGGER guard_ops_guard_discovery AFTER UPDATE OF access_mode,site_id ON guards FOR EACH ROW WHEN ((OLD.access_mode,OLD.site_id) IS DISTINCT FROM (NEW.access_mode,NEW.site_id)) EXECUTE FUNCTION guard_ops_enqueue('guard');
CREATE TRIGGER guard_ops_site_discovery AFTER UPDATE OF company_id ON sites FOR EACH ROW WHEN (OLD.company_id IS DISTINCT FROM NEW.company_id) EXECUTE FUNCTION guard_ops_enqueue('site');
