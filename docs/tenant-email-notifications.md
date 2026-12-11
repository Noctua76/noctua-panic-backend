# Tenant-scoped email correction

Starting main: `091bf51946f229181cd016a9c61d9347193f4a0e`.
Branch: `fix/tenant-scoped-email-notifications`. Review only; no merge/deployment authorized.

## Trusted sources

| Type | Authoritative source | Content / time basis |
|---|---|---|
| SHIFT_DELAY | operational_events → scheduled_shifts (matching site) → sites → companies | Assigned guard through guards with matching site; wall-clock scheduled start/end retained, company timezone labelled, threshold unchanged at 15 minutes. |
| TEST_ALERT | Existing authenticated `/alerts/test` effective_company_id → existing `test_alert` summary row | Source and creation instant from server; naive alert_events timestamp uses existing database UTC basis then company timezone. |
| PANIC_ALERT | Existing requireGuardAuth → guard/session/site → incident → company | Only the server-generated Panic marker is captured. Incident/site company agreement required. Bound guard session supplies scheduled start/end; absent/invalid session is Unknown. Existing incident trigger_time UTC basis converted to company timezone. GPS/address only from the authorized incident row. |

No company selector is accepted from a request body. No new HTTP endpoint, Settings control, permission, delivery integration or request is added. Phone recipients still resolve exclusively through the existing phone dispatcher; email never reads alert_recipients.

## Internal policy

Default company roles are company_administrator, operations_manager and supervisor. In addition, an active standard-access system_owner whose users.company_id matches the originating company is a default recipient when that company has tenant_type='demo'. This applies to SHIFT_DELAY, TEST_ALERT and PANIC_ALERT without an include_user exception. It identifies the System Owner’s own operating environment, not global System Owner access. All defaults require status='active', access_mode='standard' and a valid primary address. A System Owner in a customer tenant is never a default recipient, including when its users.company_id matches that customer. Explicit include_user may add a same-company user, or one particular System Owner for one particular company. Cross-company non-owner additions are rejected. Exclusions override inclusion. Inactive/read-only users always fail the gates. Secondary addresses require secondary_user or secondary_role; that action does not itself include a user. System Owner secondary access must be user-specific. Every non-expiring System Owner exception requires tenant_type='demo', checked at insertion and again during resolution. Customer diagnostic access requires expiration.

Policies retain original reason/creator/activation/expiration. Updates may only revoke once with actor/time/reason; deletion and editing are rejected. The database verifies the internal actor is an active standard System Owner. No API permits company administrators to manage exceptions. Direct privileged database operators remain within the existing trusted database boundary; this change does not claim to constrain a PostgreSQL superuser.

`internal/verify-demo-email-default.sql` replaces the obsolete Demo exception preparation script. It is a read-only verification procedure using explicitly supplied verified company/user IDs. It checks the exact Demo company, authoritative user membership, role, activity and standard access, and ends with ROLLBACK. It prints no mailbox values and creates no exceptions. No production IDs, emails or identities are seeded. A user named Elias in synthetic tests represents an eligible Demo System Owner; a synthetic inactive Vaggelis is excluded. Production identity is determined by verified database relations, never names or hardcoded IDs.

## Internal provider boundary

The shared worker calls only `provider.send({to, subject, text, metadata, timeoutMs})`. The normalized result is `{status, provider, messageId, safeErrorCode}`, where status is sent/retry/failed/unknown. Worker validation, ledger mapping and retry limits depend only on this contract. A provider can be injected internally for isolated tests; production selection uses a fixed allowlist in `notifications/email-providers/index.js`.

Postmark is the only implemented production adapter, in `notifications/email-providers/postmark.js`. It owns the endpoint, token header, From/To/request serialization, response parsing, provider error decisions and timeout signal. `EMAIL_PROVIDER=postmark` explicitly selects it; when the variable is absent the existing Postmark default remains. No production environment change is required. An explicit unknown or empty value returns a terminal, non-sensitive EMAIL_PROVIDER_UNSUPPORTED result, without fallback/network access and without preventing the operational Backend from starting. No company-facing setting, dynamic module import, SES implementation, migration or provider dependency is added.

Exactly one validated mailbox is supplied per adapter request. Existing sender/metadata shape, ten-second timeout ceiling, explicit 429 retry, terminal provider/quota rejection, and uncertain-outcome handling remain equivalent. The unchanged ledger stores the normalized messageId and safeErrorCode in its existing generic columns; no schema alteration is needed. Invalid adapter results or escaping adapter errors are conservatively unknown and never automatically replayed. Future production adapters must honor the same bounded-time and uncertainty contract.

## Capture, persistence and dispatch

The one additive migration creates three internal tables: notification_email_exceptions, notification_email_sources and notification_email_deliveries, plus supporting indexes/functions/triggers. Transactional inserts capture newly created Panic incidents and Test summary rows; newly created SHIFT_DELAY events are captured similarly. No historical Panic/Test backfill is performed. Existing pending open SHIFT_DELAY rows retain bounded discovery through the existing monitor. No 15-minute detector, event uniqueness, schedule, incident insert values or provider phone logic changes.

The independent worker prepares up to 50 sources and processes up to 100 deliveries, with a 20-second cycle budget and 10-second provider timeout. PANIC sources and deliveries have priority. Policy is checked both on preparation and immediately before the request. A kick arriving during a running cycle requests another cycle. Database row locks with SKIP LOCKED and unique constraints coordinate concurrent workers. Indexes support pending-source and due-delivery work; the legacy shift status update is bounded to 100 unfinished sources. The worker starts after migrations, runs independently of the Dashboard, and resumes persisted work after restart.

Normalized destinations are deduplicated case-insensitively across users and primary/secondary addresses for each source. A shared address belongs to the first eligible user by stable user ID. One Postmark HTTP request contains one mailbox in To and no Cc/Bcc. The primary key constraint required by the task includes company/type/source/user/email; an additional company/type/source/email unique constraint prevents duplicate shared-mailbox delivery. Attempts and safe outcomes are persisted per address. The results() service reader is explicitly company/type/source scoped and returns per-recipient result, attempt count, provider ID and safe error code; no new public delivery-history API is introduced.

## Canonical Test Alert channel isolation

The dispatcher reserves exactly one tenant-scoped `test_alert` row in an explicit transaction, using the authenticated route's `effective_company_id`. Its existing INSERT trigger captures the `TEST_ALERT` source in that transaction. Only after COMMIT does `onTestReserved` wake the independent email worker; SMS/Voice then execute. Recipient/provider/audit errors cannot roll back that committed source.

The reservation ID becomes `result.test_id`, the email source ID, each phone result's `test_id`, the recipient-audit payload's `test_id`, the canonical history row ID and the API's email source reference. Final phone results UPDATE that same tenant/type/mode-checked row; the legacy summary INSERT is incident-only. Existing response/history fields remain; test IDs and safe audit diagnostics are additive. A recipient audit failure is reported separately and does not change successful provider results or suppress the other channel. If final summary persistence itself is unavailable, the response exposes `TEST_SUMMARY_WRITE_FAILED` and the durable history remains processing rather than claiming persisted completion.

A trusted internal replay using the same `test_id` reads the existing tenant-scoped canonical row and never repeats phone side effects, including an in-flight/interrupted attempt. The email ledger independently resumes using its existing uniqueness and retry rules. A new explicit POST remains a new test; no public body-supplied company or test ID is accepted, and no new Settings control or request contract is introduced. There is no automatic phone retry after an uncertain attempt.

## Failure isolation and honest idempotency

Email is never awaited by `/alert` or `/alerts/test`. The durable source exists before the async kick. Questionnaire enqueue occurs before the independently protected phone-dispatch await. Notification exceptions after successful incident creation return a notification-delivery failure object with the existing successful incident response instead of reporting incident-processing failure. Existing phone requests and arguments are unchanged. Test response adds queued email/source reference without changing existing result fields. Email status is distinct from physical inbox delivery: sent means provider acceptance only.

Postmark does **not** support idempotency keys (official source: https://postmarkapp.com/support/article/what-is-an-idempotency-key). A strict exactly-once remote-send guarantee is therefore impossible across an HTTP/DB crash boundary. The ledger commits sending before the request. An explicit HTTP 429 rejection is retried after five minutes, at most five attempts. Provider rejections including quota/auth/configuration failures are terminal. Network timeouts, malformed/ambiguous responses and interrupted sending rows become unknown and are never automatically resent; an operator must reconcile them with Postmark before any separately authorized action. This favors avoiding duplicate alerts over an unsupported delivery guarantee. Submitted message IDs are retained; tokens, raw provider responses and sensitive payloads are not logged or persisted in audit error fields.

Quota exhaustion is not bypassed. All tests inject mocked fetch/provider implementations. No live Postmark, SMS, Voice, Push, Panic or OpenAI call is authorized or used.

## Release dependency (not executed)

Review and accept the exact PR; verify protected backup/schema readiness under the existing release process; apply the additive migration before activating this Backend. No Dashboard or Guard deployment, operational threshold change, new company setting or provider credential modification is required. The Demo default needs no internal exception or production seed. Customer diagnostic access remains user-specific and time-limited, and requires separate internal authorization. No new paid infrastructure.

## Demo System Owner default correction

This correction changes recipient resolution only; no migration, provider adapter, templates, SMS/Voice dispatch, thresholds, source capture, retry/idempotency policy, Dashboard or Guard changes. The same resolver is used both when preparing deliveries and immediately before sending, so changed membership, inactive/read-only access, company type and exclusions are re-evaluated. Primary-only remains the default; secondary still needs the existing explicit opt-in policy. Existing company roles and authorized temporary customer diagnostic exceptions remain unchanged.

Focused real-PostgreSQL regressions cover all three scopes: automatic own-Demo selection without exception records; inactive/read-only exclusion even with inclusion; normalized primary-only and invalid-primary rejection; customer rejection without a temporary exception, revocation and expiry; membership and Demo reclassification; full mocked two-tenant delivery with one recipient per request, no cross-company content, and restart/retry deduplication. No real identities or email addresses are used.
