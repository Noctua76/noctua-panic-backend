SET LOCAL lock_timeout = '5s';

ALTER TABLE guard_sessions
  ADD COLUMN IF NOT EXISTS attendance_login_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS attendance_logout_at TIMESTAMPTZ;

-- The existing writers use transaction-time NOW() and declare the basis of
-- the original field. Preserve that same instant before the naive column
-- loses its offset, including in the Athens DST fold. Existing rows stay intact.
CREATE FUNCTION capture_guard_attendance_instants() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  marker_suffix text := '@' || md5(current_query());
  login_basis text := current_setting('aegis.guard_login_basis', true);
  logout_basis text := current_setting('aegis.guard_logout_basis', true);
BEGIN
  IF TG_OP = 'INSERT' OR NEW.login_time IS DISTINCT FROM OLD.login_time THEN
    NEW.attendance_login_at := CASE
      WHEN login_basis = 'Europe/Athens' || marker_suffix
        AND NEW.login_time = NOW() AT TIME ZONE 'Europe/Athens' THEN NOW()
    END;
  ELSE
    NEW.attendance_login_at := OLD.attendance_login_at;
  END IF;

  IF TG_OP = 'INSERT' OR NEW.logout_time IS DISTINCT FROM OLD.logout_time THEN
    NEW.attendance_logout_at := CASE
      WHEN logout_basis = 'Europe/Athens' || marker_suffix
        AND NEW.logout_time = NOW() AT TIME ZONE 'Europe/Athens' THEN NOW()
      WHEN logout_basis = 'database-session' || marker_suffix
        AND NEW.logout_time = NOW()::timestamp THEN NOW()
    END;
  ELSE
    NEW.attendance_logout_at := OLD.attendance_logout_at;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER guard_attendance_instants
  BEFORE INSERT OR UPDATE ON guard_sessions
  FOR EACH ROW EXECUTE FUNCTION capture_guard_attendance_instants();
