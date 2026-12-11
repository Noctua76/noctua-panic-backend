-- READ-ONLY VERIFICATION ONLY. No exception, migration, seed or provider call.
-- Supply actual company/user IDs only after protected read-only identity review.
-- psql ... -v verified_company_id=... -v verified_user_id=... -f internal/verify-demo-email-default.sql
-- No email values are returned. This verifies database gates; the common resolver
-- additionally validates/normalizes the mailbox and applies scoped exclusions.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout='5s';
SELECT c.id AS company_id, u.id AS user_id,
       c.name='Aegis Link Demo Environment' AS expected_demo_name,
       c.tenant_type='demo' AS demo_tenant,
       c.status IN ('active','pilot') AS company_eligible,
       u.company_id=c.id AS authoritative_membership,
       u.role='system_owner' AS system_owner,
       u.status='active' AS active_user,
       u.access_mode='standard' AS standard_access,
       NULLIF(BTRIM(u.email),'') IS NOT NULL AS primary_present,
       false AS include_user_exception_required
FROM companies c JOIN users u ON u.id=:'verified_user_id'::integer
WHERE c.id=:'verified_company_id'::integer;
ROLLBACK;
