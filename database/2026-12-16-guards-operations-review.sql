SET LOCAL lock_timeout = '5s';

-- Classification over the existing ledger. An early logout does not end a scheduled window.
CREATE VIEW guard_ops_shift_review_patrols AS
 SELECT h.company_id,h.site_id,h.guard_id,h.session_id,h.id AS history_id,h.guard_name,h.site_name,
        gs.scheduled_shift_start,gs.scheduled_shift_end,occ.timezone,occ.point_id,
        o.source_key,o.schedule_id,o.schedule_type,o.random_occurrence_id,o.scheduled_at,o.missed_at,
        h.started_at,h.observed_at,h.acknowledged_at,h.acknowledged_by
 FROM guard_operational_history h
 JOIN guard_operational_patrol_observations o ON (o.company_id,o.site_id,o.guard_id,o.session_id,o.source_key)
   =(h.company_id,h.site_id,h.guard_id,h.session_id,h.source_key)
 JOIN guard_operational_occurrences occ ON (occ.company_id,occ.site_id,occ.source_key)
   =(o.company_id,o.site_id,o.source_key)
 JOIN guard_sessions gs ON (gs.id,gs.site_id,gs.guard_id)=(o.session_id,o.site_id,o.guard_id)
 JOIN sites s ON (s.company_id,s.id)=(h.company_id,h.site_id) AND s.status<>'archived'
 JOIN companies co ON co.id=h.company_id AND co.status IN ('active','pilot')
 WHERE h.source_type='patrol' AND h.reason_code='PATROL_MISSED' AND h.ended_at IS NULL
   AND o.terminal_at IS NULL AND occ.owner_count=1 AND NOT occ.coverage_limited
   AND occ.scheduled_at=o.scheduled_at
   AND occ.local_at>=gs.scheduled_shift_start AND occ.local_at<gs.scheduled_shift_end
   AND gs.scheduled_shift_end AT TIME ZONE occ.timezone<=transaction_timestamp()
   AND o.missed_at<=transaction_timestamp()
   AND guard_ops_owner_valid(h.company_id,h.guard_id,h.site_id,h.session_id,h.source_type,h.incident_id);

CREATE INDEX guard_ops_open_missed_review ON guard_operational_history(company_id,session_id,id)
 WHERE ended_at IS NULL AND source_type='patrol' AND reason_code='PATROL_MISSED';

CREATE TABLE guard_ops_shift_review_actions (
 id bigserial PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 site_id integer NOT NULL REFERENCES sites(id),
 guard_id integer NOT NULL REFERENCES guards(id),
 session_id integer NOT NULL REFERENCES guard_sessions(id),
 revision text NOT NULL CHECK(length(revision)=32),
 action text NOT NULL CHECK(action IN ('note','completed')),
 at timestamptz NOT NULL DEFAULT clock_timestamp(),
 actor_user_id integer NOT NULL REFERENCES users(id),
 actor_name text NOT NULL,
 request_id uuid NOT NULL,
 note text CHECK(length(note)<=2000),
 snapshot jsonb,
 UNIQUE(company_id,actor_user_id,request_id),
 CHECK((action='completed')=(snapshot IS NOT NULL)),
 CHECK(action<>'note' OR note IS NOT NULL)
);
CREATE UNIQUE INDEX guard_ops_review_completed ON guard_ops_shift_review_actions(company_id,site_id,guard_id,session_id,revision)
 WHERE action='completed';
CREATE INDEX guard_ops_review_actions_scope ON guard_ops_shift_review_actions(company_id,site_id,guard_id,session_id,id DESC);
CREATE TRIGGER guard_ops_review_action_immutable BEFORE UPDATE OR DELETE ON guard_ops_shift_review_actions
 FOR EACH ROW EXECUTE FUNCTION guard_ops_immutable_action();

CREATE TABLE guard_ops_assignment_history (
 id bigserial PRIMARY KEY, company_id integer NOT NULL, occurrence_id bigint NOT NULL, site_id integer NOT NULL,
 local_day date NOT NULL, at timestamptz NOT NULL, active boolean NOT NULL, basis text NOT NULL,
 occurrence jsonb NOT NULL
);
CREATE INDEX guard_ops_assignment_history_scope ON guard_ops_assignment_history(company_id,site_id,local_day,occurrence_id,id DESC);
CREATE TRIGGER guard_ops_assignment_history_immutable BEFORE UPDATE OR DELETE ON guard_ops_assignment_history
 FOR EACH ROW EXECUTE FUNCTION guard_ops_immutable_action();

INSERT INTO guard_ops_assignment_history(company_id,occurrence_id,site_id,local_day,at,active,basis,occurrence)
 SELECT company_id,id,site_id,local_at::date,COALESCE(last_assessed_at,transaction_timestamp()),true,'existing_assessment',to_jsonb(o)
 FROM guard_operational_occurrences o WHERE coverage_limited;

CREATE FUNCTION guard_ops_assignment_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND NEW.coverage_limited=OLD.coverage_limited THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' AND NOT NEW.coverage_limited THEN RETURN NEW; END IF;
 INSERT INTO guard_ops_assignment_history(company_id,occurrence_id,site_id,local_day,at,active,basis,occurrence)
 VALUES (NEW.company_id,NEW.id,NEW.site_id,NEW.local_at::date,clock_timestamp(),NEW.coverage_limited,
         CASE WHEN NEW.coverage_limited THEN 'multiple_eligible_sessions' ELSE 'reassessment' END,to_jsonb(NEW));
 RETURN NEW;
END $$;
CREATE TRIGGER guard_ops_assignment_transition AFTER INSERT OR UPDATE OF coverage_limited ON guard_operational_occurrences
 FOR EACH ROW EXECUTE FUNCTION guard_ops_assignment_audit();
