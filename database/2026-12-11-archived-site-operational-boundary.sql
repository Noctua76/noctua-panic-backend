-- Additive write boundary: no source/history rows are rewritten or deleted.
-- FOR SHARE serializes a new operational write with archive/restore's row update.
CREATE FUNCTION reject_archived_site_operation() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_catalog AS $$
DECLARE site_status text;
BEGIN
 IF NEW.site_id IS NOT NULL THEN
  SELECT status INTO site_status FROM sites WHERE id=NEW.site_id FOR SHARE;
  IF site_status='archived' THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='SITE_ARCHIVED'; END IF;
 END IF;
 RETURN NEW;
END $$;
DO $$
DECLARE target text;
BEGIN
 FOREACH target IN ARRAY ARRAY['guard_sessions','guard_shifts','scheduled_shifts','incidents','guard_shift_reports','patrol_points','patrol_schedules','patrol_logs','patrol_scans','random_patrol_days','random_patrol_occurrences','operational_events','push_subscriptions'] LOOP
  EXECUTE format('CREATE TRIGGER archived_site_new_operation BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION reject_archived_site_operation()',target);
 END LOOP;
END $$;
-- Existing discovery infrastructure carries lifecycle changes through its bounded rescans.
CREATE TRIGGER guard_ops_site_lifecycle_discovery AFTER UPDATE OF status ON sites
 FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION guard_ops_enqueue('site');
-- Site-scoped coverage allows current totals to exclude archived sites without
-- reconstructing historical occurrences on every Dashboard read.
CREATE INDEX guard_ops_limited_site ON guard_operational_occurrences(company_id,site_id) WHERE coverage_limited;
