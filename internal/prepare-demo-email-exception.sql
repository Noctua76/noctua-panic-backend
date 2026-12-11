-- PREPARATION ONLY. Not part of migrations; not executed by startup or CI.
-- First inspect the real records in protected custody (read-only):
-- SELECT id,name,tenant_type,status FROM companies WHERE name='Aegis Link Demo Environment';
-- SELECT id,full_name,username,company_id,role,status,access_mode FROM users WHERE role='system_owner';
-- Confirm Elias's exact account, the exact Demo company and the internal creator.
-- psql ... -v verified_company_id=... -v verified_user_id=... -v verified_creator_id=... -f internal/prepare-demo-email-exception.sql
-- This procedure ALWAYS ROLLS BACK. No production IDs, emails or credentials are seeded.
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('aegis.demo_email_company', :'verified_company_id', true),
       set_config('aegis.demo_email_user', :'verified_user_id', true),
       set_config('aegis.demo_email_creator', :'verified_creator_id', true);
DO $$
DECLARE company integer:=current_setting('aegis.demo_email_company')::integer;
 recipient integer:=current_setting('aegis.demo_email_user')::integer;
 creator integer:=current_setting('aegis.demo_email_creator')::integer;
 kind text;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM companies WHERE id=company AND name='Aegis Link Demo Environment' AND tenant_type='demo' AND status IN ('active','pilot')) THEN RAISE EXCEPTION 'VERIFIED_DEMO_REQUIRED'; END IF;
 IF NOT EXISTS(SELECT 1 FROM users WHERE id=recipient AND role='system_owner' AND status='active' AND access_mode='standard' AND NULLIF(BTRIM(email),'') IS NOT NULL) THEN RAISE EXCEPTION 'VERIFIED_OWNER_RECIPIENT_REQUIRED'; END IF;
 IF EXISTS(SELECT 1 FROM notification_email_exceptions WHERE user_id=recipient AND company_id<>company AND action='include_user' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>NOW())) THEN RAISE EXCEPTION 'REVIEW_EXISTING_NON_DEMO_EXCEPTION'; END IF;
 FOREACH kind IN ARRAY ARRAY['SHIFT_DELAY','TEST_ALERT','PANIC_ALERT'] LOOP
  IF NOT EXISTS(SELECT 1 FROM notification_email_exceptions WHERE company_id=company AND notification_type=kind AND action='include_user' AND user_id=recipient AND revoked_at IS NULL AND activates_at<=NOW() AND expires_at IS NULL) THEN
   INSERT INTO notification_email_exceptions(company_id,notification_type,action,user_id,reason,created_by)
   VALUES(company,kind,'include_user',recipient,'Verified Owner Demo-only email notification custody',creator);
  END IF;
 END LOOP;
END $$;
-- Review only sanitized policy identifiers inside the transaction. No provider dispatch occurs.
SELECT company_id,notification_type,action,user_id,created_by,activates_at,expires_at,revoked_at
FROM notification_email_exceptions WHERE company_id=current_setting('aegis.demo_email_company')::integer
AND user_id=current_setting('aegis.demo_email_user')::integer;
ROLLBACK;
