-- Additive, internal-only email policy and durable delivery ledger. No historical alert replay.
CREATE TABLE notification_email_exceptions (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 company_id integer NOT NULL REFERENCES companies(id),
 notification_type text NOT NULL CHECK (notification_type IN ('SHIFT_DELAY','TEST_ALERT','PANIC_ALERT')),
 action text NOT NULL CHECK (action IN ('include_user','exclude_user','exclude_role','secondary_user','secondary_role')),
 user_id integer REFERENCES users(id), role text,
 reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
 created_by integer NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
 activates_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz,
 revoked_at timestamptz, revoked_by integer REFERENCES users(id), revocation_reason text,
 CHECK ((action IN ('include_user','exclude_user','secondary_user') AND user_id IS NOT NULL AND role IS NULL)
     OR (action IN ('exclude_role','secondary_role') AND user_id IS NULL AND role IS NOT NULL)),
 CHECK (expires_at IS NULL OR expires_at > activates_at),
 CHECK ((revoked_at IS NULL AND revoked_by IS NULL AND revocation_reason IS NULL)
     OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND length(btrim(revocation_reason))>0))
);
CREATE INDEX notification_email_exceptions_scope ON notification_email_exceptions(company_id,notification_type) WHERE revoked_at IS NULL;
CREATE FUNCTION notification_email_exception_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_catalog AS $$
DECLARE owner_role text; owner_tenant integer; kind text;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'EMAIL_POLICY_APPEND_ONLY'; END IF;
 IF TG_OP='UPDATE' THEN
   IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR
      (to_jsonb(NEW)-ARRAY['revoked_at','revoked_by','revocation_reason']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['revoked_at','revoked_by','revocation_reason']) THEN RAISE EXCEPTION 'EMAIL_POLICY_IMMUTABLE'; END IF;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM users WHERE id=CASE WHEN TG_OP='INSERT' THEN NEW.created_by ELSE NEW.revoked_by END
    AND role='system_owner' AND status='active' AND access_mode='standard') THEN RAISE EXCEPTION 'EMAIL_POLICY_INTERNAL_ONLY'; END IF;
 SELECT tenant_type INTO kind FROM companies WHERE id=NEW.company_id;
 IF NEW.user_id IS NOT NULL THEN
  SELECT role,company_id INTO owner_role,owner_tenant FROM users WHERE id=NEW.user_id;
  IF NEW.action IN ('include_user','secondary_user') AND owner_role<>'system_owner' AND owner_tenant<>NEW.company_id THEN RAISE EXCEPTION 'EMAIL_POLICY_TENANT_MISMATCH'; END IF;
  IF NEW.action IN ('include_user','secondary_user') AND owner_role='system_owner' AND kind<>'demo' AND NEW.expires_at IS NULL THEN RAISE EXCEPTION 'EMAIL_POLICY_EXPIRY_REQUIRED'; END IF;
 END IF;
 -- A role exception never globally includes System Owners, nor enables their secondary address.
 IF NEW.role='system_owner' AND NEW.action='secondary_role' THEN RAISE EXCEPTION 'EMAIL_POLICY_USER_REQUIRED'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER notification_email_exception_guard BEFORE INSERT OR UPDATE OR DELETE ON notification_email_exceptions FOR EACH ROW EXECUTE FUNCTION notification_email_exception_guard();

CREATE TABLE notification_email_sources (
 company_id integer NOT NULL REFERENCES companies(id), notification_type text NOT NULL CHECK(notification_type IN ('SHIFT_DELAY','TEST_ALERT','PANIC_ALERT')),
 source_id bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), prepared_at timestamptz,
 PRIMARY KEY(company_id,notification_type,source_id)
);
CREATE INDEX notification_email_sources_pending ON notification_email_sources((CASE notification_type WHEN 'PANIC_ALERT' THEN 0 ELSE 1 END),created_at) WHERE prepared_at IS NULL;
CREATE TABLE notification_email_deliveries (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 company_id integer NOT NULL, notification_type text NOT NULL, source_id bigint NOT NULL,
 user_id integer NOT NULL REFERENCES users(id), destination_email text NOT NULL,
 address_kind text NOT NULL CHECK(address_kind IN ('primary','secondary')),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','retry','failed','unknown','cancelled')),
 attempt_count integer NOT NULL DEFAULT 0, provider_message_id text, safe_error_code text,
 created_at timestamptz NOT NULL DEFAULT now(), attempted_at timestamptz, sent_at timestamptz, failed_at timestamptz,
 next_attempt_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(company_id,notification_type,source_id) REFERENCES notification_email_sources(company_id,notification_type,source_id),
 CHECK(destination_email=lower(btrim(destination_email)) AND destination_email !~ '[,;<>[:space:]]'),
 UNIQUE(company_id,notification_type,source_id,user_id,destination_email),
 -- Shared addresses must never receive the same event twice, even across different users.
 UNIQUE(company_id,notification_type,source_id,destination_email)
);
CREATE INDEX notification_email_deliveries_due ON notification_email_deliveries((CASE notification_type WHEN 'PANIC_ALERT' THEN 0 ELSE 1 END),id,next_attempt_at) WHERE status IN ('pending','retry');
CREATE INDEX notification_email_deliveries_sending ON notification_email_deliveries(attempted_at) WHERE status='sending';
CREATE FUNCTION notification_email_capture() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_catalog AS $$
DECLARE tenant integer; kind text;
BEGIN
 IF TG_TABLE_NAME='operational_events' THEN
  IF NEW.event_type<>'SHIFT_DELAY' OR NEW.email_status<>'pending' THEN RETURN NEW; END IF;
  SELECT s.company_id INTO tenant FROM scheduled_shifts ss JOIN sites s ON s.id=ss.site_id WHERE ss.id=NEW.scheduled_shift_id AND ss.site_id=NEW.site_id;
  kind:='SHIFT_DELAY';
 ELSIF TG_TABLE_NAME='incidents' THEN
  -- This is the existing server-generated Panic marker, not a request-body flag.
  IF NEW.ai_summary IS DISTINCT FROM 'Panic alert triggered from web app.' THEN RETURN NEW; END IF;
  SELECT s.company_id INTO tenant FROM sites s JOIN guards g ON g.site_id=s.id WHERE s.id=NEW.site_id AND g.id=NEW.guard_ref AND s.company_id=NEW.company_id;
  kind:='PANIC_ALERT';
 ELSE
  IF NEW.event_type<>'test_alert' OR NEW.mode<>'test' THEN RETURN NEW; END IF;
  tenant:=NEW.company_id;kind:='TEST_ALERT';
 END IF;
 IF tenant IS NOT NULL THEN
  INSERT INTO notification_email_sources(company_id,notification_type,source_id) VALUES(tenant,kind,NEW.id) ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER notification_email_capture_shift AFTER INSERT ON operational_events FOR EACH ROW EXECUTE FUNCTION notification_email_capture();
CREATE TRIGGER notification_email_capture_panic AFTER INSERT ON incidents FOR EACH ROW EXECUTE FUNCTION notification_email_capture();
CREATE TRIGGER notification_email_capture_test AFTER INSERT ON alert_events FOR EACH ROW EXECUTE FUNCTION notification_email_capture();
REVOKE ALL ON notification_email_exceptions,notification_email_sources,notification_email_deliveries FROM PUBLIC;
