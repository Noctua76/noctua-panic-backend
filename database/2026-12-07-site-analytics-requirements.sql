-- Prospective evidence only. Existing rows receive an observation at migration
-- time, never a backdated historical roster or reconstructed requirement.
CREATE TABLE site_analytics_requirement_history (
 id bigserial PRIMARY KEY,
 company_id integer NOT NULL,
 site_id integer NOT NULL,
 observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 site_status text NOT NULL,
 coverage_type text,
 shift_rules jsonb,
 required_shifts integer,
 assigned_guards integer NOT NULL CHECK (assigned_guards >= 0)
);
CREATE INDEX site_analytics_requirement_history_scope
 ON site_analytics_requirement_history(company_id,site_id,observed_at,id);
CREATE FUNCTION site_analytics_record_requirement(target_site integer) RETURNS void
 LANGUAGE plpgsql AS $$
BEGIN
 -- Serialize evidence for a site; no guard identifiers stored.
 PERFORM pg_advisory_xact_lock(hashtext('site-analytics-requirement:'||target_site::text));
 INSERT INTO site_analytics_requirement_history(company_id,site_id,site_status,coverage_type,shift_rules,required_shifts,assigned_guards)
 SELECT s.company_id,s.id,s.status,s.coverage_type,s.shift_rules,s.required_shifts,
  (SELECT count(*)::int FROM guards g WHERE g.site_id=s.id AND g.active=true AND g.access_mode='standard')
 FROM sites s WHERE s.id=target_site AND s.company_id IS NOT NULL AND s.status IS NOT NULL;
END $$;
CREATE FUNCTION site_analytics_site_requirement_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM site_analytics_record_requirement(NEW.id);
 RETURN NEW;
END $$;
CREATE FUNCTION site_analytics_guard_requirement_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_site integer; new_site integer; target integer;
BEGIN
 IF TG_OP <> 'INSERT' THEN old_site:=OLD.site_id; END IF;
 IF TG_OP <> 'DELETE' THEN new_site:=NEW.site_id; END IF;
 FOR target IN SELECT DISTINCT x FROM unnest(ARRAY[old_site,new_site]) x WHERE x IS NOT NULL ORDER BY x LOOP
   PERFORM site_analytics_record_requirement(target);
 END LOOP;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER site_analytics_site_requirement_insert AFTER INSERT ON sites
 FOR EACH ROW EXECUTE FUNCTION site_analytics_site_requirement_change();
CREATE TRIGGER site_analytics_site_requirement_update AFTER UPDATE OF shift_rules,coverage_type,required_shifts,status,company_id ON sites
 FOR EACH ROW WHEN ((OLD.shift_rules,OLD.coverage_type,OLD.required_shifts,OLD.status,OLD.company_id)
 IS DISTINCT FROM (NEW.shift_rules,NEW.coverage_type,NEW.required_shifts,NEW.status,NEW.company_id))
 EXECUTE FUNCTION site_analytics_site_requirement_change();
CREATE TRIGGER site_analytics_guard_requirement_insert_delete AFTER INSERT OR DELETE ON guards
 FOR EACH ROW EXECUTE FUNCTION site_analytics_guard_requirement_change();
CREATE TRIGGER site_analytics_guard_requirement_update AFTER UPDATE OF site_id,active,access_mode ON guards
 FOR EACH ROW WHEN ((OLD.site_id,OLD.active,OLD.access_mode) IS DISTINCT FROM (NEW.site_id,NEW.active,NEW.access_mode))
 EXECUTE FUNCTION site_analytics_guard_requirement_change();
-- A migration-time observation is the first trustworthy historical boundary.
INSERT INTO site_analytics_requirement_history(company_id,site_id,site_status,coverage_type,shift_rules,required_shifts,assigned_guards)
SELECT s.company_id,s.id,s.status,s.coverage_type,s.shift_rules,s.required_shifts,
  (SELECT count(*)::int FROM guards g WHERE g.site_id=s.id AND g.active=true AND g.access_mode='standard')
FROM sites s WHERE s.company_id IS NOT NULL AND s.status IS NOT NULL;
CREATE FUNCTION site_analytics_requirement_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'SITE_ANALYTICS_REQUIREMENT_IMMUTABLE'; END $$;
CREATE TRIGGER site_analytics_requirement_immutable BEFORE UPDATE OR DELETE ON site_analytics_requirement_history
 FOR EACH ROW EXECUTE FUNCTION site_analytics_requirement_immutable();
