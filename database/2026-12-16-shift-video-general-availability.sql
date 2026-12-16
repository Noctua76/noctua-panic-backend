-- Company provisioning uses the same operational states as the existing video authorization.
-- A policy already configured for a company takes precedence during later status changes.
CREATE FUNCTION provision_default_shift_video_policy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO shift_report_video_policies (
    company_id, enabled, live_enabled, audio_enabled, voice_enabled, retention_days, reason
  )
  VALUES (NEW.id, true, true, true, true, 1, 'Default policy for operational companies')
  ON CONFLICT (company_id) DO NOTHING;
  RETURN NEW;
END;
$$;

-- Install the trigger before the backfill so that onboarding cannot fall between them.
CREATE TRIGGER shift_video_company_policy_default
AFTER INSERT OR UPDATE OF status ON companies
FOR EACH ROW WHEN (NEW.status IN ('active', 'pilot'))
EXECUTE FUNCTION provision_default_shift_video_policy();

-- Preserve the prior limits and policy metadata on existing rows and leave other companies alone.
-- The capture lifecycle and all historical video rows are outside this migration.
INSERT INTO shift_report_video_policies AS policy (
  company_id, enabled, live_enabled, audio_enabled, voice_enabled, retention_days, reason
)
SELECT id, true, true, true, true, 1, 'General availability of Shift Reports video and NYRA'
FROM companies
WHERE status IN ('active', 'pilot')
ON CONFLICT (company_id) DO UPDATE SET
  enabled = EXCLUDED.enabled,
  live_enabled = EXCLUDED.live_enabled,
  audio_enabled = EXCLUDED.audio_enabled,
  voice_enabled = EXCLUDED.voice_enabled,
  updated_at = now()
WHERE NOT (policy.enabled AND policy.live_enabled AND policy.audio_enabled AND policy.voice_enabled);
