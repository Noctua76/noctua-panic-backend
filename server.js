const {archivedSiteResponse,enforceOperationalSiteAccess,operationalExclusions}=require('./operations/site-lifecycle-policy');
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require("crypto");
const morgan = require('morgan');
const {sensitiveResponseCache, SAFE_ACCESS_LOG_FORMAT, safeRequestError} = require('./security/sensitive-response-cache');
const { Vonage } = require('@vonage/server-sdk');
const pool = require("./db");
const { readOpenIncidentCounts } = require("./incident-attention-counts");
const { createGuardOperationalService } = require("./operations/guard-operational");
const { registerGuardOperationalRoutes } = require("./operations/guard-operational-routes");
const { readWorkspaceIncident, PAGE_SIZE: guardReviewPageSize } = require("./operations/guard-workspace");
const { effectiveCompany, parseIncidentPage, readOpenWorkspace, readIncidentHistory, readIncidentDetail } = require("./operations/live-incidents");
const guardOperationalService = createGuardOperationalService({pool});
const { createQuestionnaireRuntime } = require("./questionnaire/runtime");
const { registerQuestionnaireRoutes } = require("./questionnaire/routes");
const questionnaireRuntime = createQuestionnaireRuntime();
const bcrypt = require("bcrypt");
const puppeteer = require("puppeteer");
const multer = require("multer");
const { createClient } = require("@supabase/supabase-js");
const WebSocket = require("ws");
const webpush = require("web-push");
const nodemailer = require("nodemailer");
const createRuntimeRouter = require("./runtime/routes");
const createAnonymousInstallRouter =
  require("./runtime/anonymous-install.routes");
const { createSystemStatusService } = require("./system-status");
const { runMigrations } = require("./database/run-migrations");
const { createCorsOptions } = require("./security/cors-policy");
const { createAuthProtection } = require("./security/auth-protection");
const { createAlertDispatcher } = require("./notifications/alert-dispatch");
const { createEmailNotificationService, isolateIncidentNotifications } = require("./notifications/email-notifications");
const emailNotifications = createEmailNotificationService({pool});
const { createTestAlertResultReader } = require("./notifications/alert-result-reader");
const {
  attachCorrectionsToRows,
  createPatrolCorrectionsRouter,
} = require("./patrol/corrections");
const {
  createRandomPatrolRouter,
  generateRandomPatrolsForCurrentLocalDay,
} = require("./patrol/random-patrols");
const { PATROL_TIMING } = require("./patrol/lifecycle");
const { createPatrolScanLocation } = require("./patrol/scan-location");
const patrolScanLocation = createPatrolScanLocation({
  pool,
  enabled: process.env.PATROL_SCAN_GEOAPIFY_ENABLED === "true",
  apiKey: process.env.PATROL_SCAN_GEOAPIFY_API_KEY,
});
const { createShiftReportsRouter } = require("./reports/shift-reports");
const { createShiftReportVideoRuntime } = require("./reports/video/routes");
const { createSupabaseGuardReportsStorage } = require("./storage/supabase-storage");
const { registerSiteSopRoutes } = require("./site-sop");
const {
  PASSWORD_SETUP_TOKEN_TTL_MINUTES,
  commitGuardPasswordReset,
  createPasswordSetupToken,
  evaluatePasswordChangeCredential,
  generateTemporaryPassword,
  getTempPasswordTtlHours,
  parsePasswordSetupToken,
  validateGuardPassword,
} = require("./auth/guard-password-lifecycle");
const { createDashboardRbac } = require("./auth/dashboard-rbac");
const { resetDashboardUserPassword } = require("./auth/dashboard-user-password-reset");
const { enforceDashboardPasswordChange } = require("./auth/dashboard-password-gate");
const { changeDashboardPassword } = require("./auth/dashboard-password-change");
const { createCompaniesRouter } = require("./admin/companies");
const { createSiteWithOperationalId } = require("./sites/operational-id");
const { resolveTenantContext, recordTenantAudit, enforceTenantContextBoundary, createTenantContextRouter } = require("./auth/tenant-context");
const { INCIDENT_RESOLVED_RECENT_HOURS } = require("./incident-timeline");
const {
  GUARD_LOCATION_UPDATE_SQL,
  parseGuardCoordinates,
  shouldReverseGeocodeLocation,
} = require("./guard-location");

// ================================
// TIMEZONE HELPERS
// ================================

async function getCompanyTimezone(companyId) {
  const result = await pool.query(
    `
    SELECT timezone
    FROM companies
    WHERE id = $1
    LIMIT 1
    `,
    [companyId]
  );

  if (result.rows.length === 0) {
    throw new Error(`Company ${companyId} not found`);
  }

  return result.rows[0].timezone || "Europe/Athens";
}

async function ensurePatrolOccurrenceIntegrity() {
  const result = await pool.query(`
    WITH duplicate_occurrences AS (
      SELECT COUNT(*)::int AS duplicate_groups
      FROM (
        SELECT 1
        FROM patrol_logs
        WHERE schedule_id IS NOT NULL
          AND scheduled_at IS NOT NULL
        GROUP BY
          schedule_id,
          COALESCE(schedule_type, 'recurring'),
          scheduled_at
        HAVING COUNT(*) > 1
      ) duplicates
    ),
    legacy_outcomes AS (
      SELECT COUNT(*)::int AS legacy_outcome_rows
      FROM patrol_logs
      WHERE was_missed IS TRUE
        OR completion_status = 'missed_completed_late'
    )
    SELECT duplicate_groups, legacy_outcome_rows
    FROM duplicate_occurrences, legacy_outcomes
  `);

  const integrity = result.rows[0] || {
    duplicate_groups: 0,
    legacy_outcome_rows: 0,
  };

  if (integrity.duplicate_groups > 0 || integrity.legacy_outcome_rows > 0) {
    console.warn("[PATROL INTEGRITY] Historical anomalies detected; records were not changed:");
  }

  return {
    readOnly: true,
    duplicateGroups: integrity.duplicate_groups,
    legacyOutcomeRows: integrity.legacy_outcome_rows,
  };
}


// ================================
// SHIFT DELAY EMAILS
// ================================

// Existing monitor keeps discovering the same pending, open SHIFT_DELAY events.
// Recipient resolution, per-address delivery and retry audit live in the shared service.
async function processPendingShiftDelayEmails() {
  await pool.query(`
    INSERT INTO notification_email_sources(company_id,notification_type,source_id)
    SELECT c.id,'SHIFT_DELAY',oe.id
    FROM operational_events oe
    JOIN scheduled_shifts ss ON ss.id=oe.scheduled_shift_id AND ss.site_id=oe.site_id
    JOIN sites s ON s.id=ss.site_id AND s.status <> 'archived'
    JOIN companies c ON c.id=s.company_id AND c.status IN ('active', 'pilot')
    WHERE oe.event_type='SHIFT_DELAY' AND oe.event_status='open' AND oe.email_status='pending'
      AND ss.scheduled_end>(NOW() AT TIME ZONE COALESCE(c.timezone,'Europe/Athens'))
      AND NOT EXISTS(SELECT 1 FROM notification_email_sources es WHERE es.company_id=c.id AND es.notification_type='SHIFT_DELAY' AND es.source_id=oe.id)
    ORDER BY oe.detected_at LIMIT 100 ON CONFLICT DO NOTHING
  `);
  emailNotifications.kick();
}

webpush.setVapidDetails(
  process.env.VAPID_SUBJECT,
  process.env.VAPID_PUBLIC_KEY,
  process.env.VAPID_PRIVATE_KEY
);

const VONAGE_PRIVATE_KEY = (process.env.VONAGE_PRIVATE_KEY || '').includes('\\n')
  ? process.env.VONAGE_PRIVATE_KEY.replace(/\\n/g, '\n')
  : process.env.VONAGE_PRIVATE_KEY;

const vonageVoice = new Vonage({
  applicationId: process.env.VONAGE_APPLICATION_ID,
  privateKey: VONAGE_PRIVATE_KEY
});

const alertDispatcher = createAlertDispatcher({
  pool,
  env: process.env,
  fetchImpl: fetch,
  voiceClient: vonageVoice,
  onTestReserved: () => emailNotifications.kick(),
});


const app = express();
const dashboardRbac = createDashboardRbac({ pool });
app.set("trust proxy", 1);
const authProtection = createAuthProtection({ pool });
const systemStatusService = createSystemStatusService({
  pool,
  env: process.env,
  fetchImpl: fetch,
  crypto,
});
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
  },
});

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    realtime: {
      transport: WebSocket,
    },
  }
);
app.use(cors(createCorsOptions(process.env)));
app.use(sensitiveResponseCache);
app.use(morgan(SAFE_ACCESS_LOG_FORMAT));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(
  "/runtime/install",
  createAnonymousInstallRouter()
);

app.use(
  "/runtime",
  createRuntimeRouter({ requireGuardAuth })
);

// --- OpenAI Assistant connection ---
const { INCIDENT_RULES, AI_MODEL } = require("./operational-rules");
const { createOperationalConfigRouter, legacyConfig } = require("./settings/operational-config");
const { createNotificationHistory } = require("./settings/notification-history");
const OpenAI = require("openai");

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

// Λειτουργία: Στέλνει το alert log στον Assistant για καταγραφή
async function processIncidentLog(message) {
  try {
    const response = await client.responses.create({
      model: AI_MODEL,
      input: message
    });

    // Model output and operational content are never logged.
    return response.output[0].content[0].text;

  } catch (err) {
    console.error("OPTIONAL_AI_REQUEST_FAILED");
    return "Assistant failed to process log";
  }
}

// ----------------------------------------------------------
// Endpoint: δέχεται incident logs από το webapp
// ----------------------------------------------------------
app.use((req, res, next) => {
  if (/^\/(?:incidents(?:\/|$)|incident-log(?:\/|$)|alert$)/.test(req.path)) {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.setHeader("Vary", "Authorization");
    res.setHeader("X-Content-Type-Options", "nosniff");
  }
  next();
});
app.post(['/incident-log', '/incident-log/guard-responses'], requireGuardAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Vary', 'Authorization');
  try {
    const {
  timestamp,
  message,
  incidentAnswers
} = req.body;

const {
  guard_id: guardId,
  session_id: sessionId,
  site_id: siteId
} = req.guard;

    if (!message) {
      return res
        .status(400)
        .json({ error: 'Field "message" is required.' });
    }

    // 1) Ωμό log για το backend / διαχειριστικό
    console.log("INCIDENT_LOG_REQUEST");

    if (incidentAnswers !== undefined || req.path === "/incident-log/guard-responses") {
      const incidentId = Number(req.body.incidentId);
      const questionLabels = {
        incident_type: "Τι είδους περιστατικό ήταν;",
        location: "Πού ακριβώς εντοπίστηκε;",
        actions_taken: "Ολοκλήρωσες τις απαιτούμενες ενέργειες; Τι έκανες;"
      };
      const keys = Object.keys(questionLabels);
      const reject = (status, code) => {
        console.warn("Guard response submission rejected");
        return res.status(status).json({ status: "error", code, responsesSaved: false });
      };
      if (!Number.isSafeInteger(incidentId) || incidentId <= 0 ||
          Number(req.body.sessionId) !== Number(sessionId)) {
        return reject(400, "INCIDENT_ASSOCIATION_REQUIRED");
      }
      if (!incidentAnswers || Array.isArray(incidentAnswers) ||
          typeof incidentAnswers !== "object" || Object.keys(incidentAnswers).length !== 3 ||
          keys.some(key => typeof incidentAnswers[key] !== "string" ||
            !incidentAnswers[key].trim() || incidentAnswers[key].length > 5000)) {
        return reject(400, "GUARD_RESPONSES_INVALID");
      }

      if (questionnaireRuntime.enabled) {
        const compatible = await questionnaireRuntime.service().submitCompatibleLegacy(req.guard, incidentId, incidentAnswers);
        if (compatible) return res.json(compatible);
      }
      await ensureIncidentGuardResponsesTable();
      const connection = await pool.connect();
      try {
        await connection.query("BEGIN");
        // Guard login uses explicit Athens wall time; timestamptz/NOW() writes to naive columns use the DB session TimeZone.
        const incidentResult = await connection.query(`
          SELECT i.id, i.status
          FROM incidents i
          JOIN sites s ON s.id = i.site_id
          JOIN companies c ON c.id = s.company_id
          JOIN guard_sessions gs ON gs.id = $4
            AND gs.guard_id = i.guard_ref AND gs.site_id = i.site_id
          WHERE i.id = $1 AND i.guard_ref = $2 AND i.site_id = $3
            AND i.company_id = $5 AND s.company_id = $5
            AND gs.logout_time IS NULL
            AND (i.trigger_time AT TIME ZONE current_setting('TimeZone')) >=
              (gs.login_time AT TIME ZONE 'Europe/Athens')
            -- The incident's implicit timestamptz-to-timestamp cast must also have a unique instant.
            AND ((i.trigger_time AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE current_setting('TimeZone')) = i.trigger_time
            AND NOT EXISTS (
              SELECT 1 FROM generate_series(-1, 1) AS h(delta)
              WHERE h.delta <> 0 AND
                (((i.trigger_time AT TIME ZONE current_setting('TimeZone')) + h.delta * INTERVAL '1 hour')
                  AT TIME ZONE current_setting('TimeZone')) = i.trigger_time
            )
            -- A missing/ambiguous local login instant cannot prove session ownership.
            AND ((gs.login_time AT TIME ZONE 'Europe/Athens') AT TIME ZONE 'Europe/Athens') = gs.login_time
            AND NOT EXISTS (
              SELECT 1 FROM generate_series(-1, 1) AS h(delta)
              WHERE h.delta <> 0 AND
                (((gs.login_time AT TIME ZONE 'Europe/Athens') + h.delta * INTERVAL '1 hour')
                  AT TIME ZONE 'Europe/Athens') = gs.login_time
            )
            -- Reject every other session that could have owned this incident instant.
            -- Auto-close/temporary expiry use NOW() in DB session time; explicit logout and shift/password/company close use Athens time.
            AND NOT EXISTS (
              SELECT 1 FROM guard_sessions other
              CROSS JOIN generate_series(-1, 1) AS h(delta)
              WHERE other.guard_id = gs.guard_id AND other.id <> gs.id
                AND (((other.login_time AT TIME ZONE 'Europe/Athens') + h.delta * INTERVAL '1 hour')
                  AT TIME ZONE 'Europe/Athens') = other.login_time
                AND (other.login_time AT TIME ZONE 'Europe/Athens') + h.delta * INTERVAL '1 hour'
                  <= (i.trigger_time AT TIME ZONE current_setting('TimeZone'))
                AND (other.logout_time IS NULL OR
                  CASE
                    WHEN other.status IN ('auto_closed', 'temporary_access_expired', 'temporary_access_revoked')
                      THEN other.logout_time AT TIME ZONE current_setting('TimeZone')
                    WHEN other.status IN ('logged_out', 'shift_boundary_timeout', 'password_reset', 'company_inactive')
                      THEN other.logout_time AT TIME ZONE 'Europe/Athens'
                    ELSE GREATEST(other.logout_time AT TIME ZONE current_setting('TimeZone'), other.logout_time AT TIME ZONE 'Europe/Athens')
                  END >= (i.trigger_time AT TIME ZONE current_setting('TimeZone')))
            )
          FOR UPDATE OF i
        `, [incidentId, guardId, siteId, sessionId, req.guard.company_id]);
        if (incidentResult.rows.length !== 1) {
          await connection.query("ROLLBACK");
          return reject(409, "INCIDENT_ASSOCIATION_INVALID");
        }
        const existing = await connection.query(`
          SELECT question_key, answer, guard_id, site_id, session_id
          FROM incident_guard_responses WHERE incident_id = $1
        `, [incidentId]);
        if (existing.rows.length) {
          const same = existing.rows.length === 3 && keys.every(key =>
            existing.rows.filter(row => row.question_key === key &&
              row.answer === incidentAnswers[key].trim() &&
              Number(row.guard_id) === Number(guardId) &&
              Number(row.site_id) === Number(siteId) &&
              Number(row.session_id) === Number(sessionId)).length === 1);
          if (!same) {
            await connection.query("ROLLBACK");
            return reject(409, "GUARD_RESPONSES_CONFLICT");
          }
        } else {
          // A read-only receipt replay is allowed after resolution; new evidence is not.
          if (!['active', 'in_progress'].includes(incidentResult.rows[0].status)) {
            await connection.query("ROLLBACK");
            return reject(409, "INCIDENT_NOT_ACCEPTING_RESPONSES");
          }
          await connection.query(`
            INSERT INTO incident_guard_responses
              (incident_id, guard_id, site_id, session_id, question_key, question_text, answer, created_at)
            SELECT $1, $2, $3, $4, q.key, q.label, q.answer, NOW()
            FROM unnest($5::text[], $6::text[], $7::text[]) AS q(key, label, answer)
          `, [incidentId, guardId, siteId, sessionId, keys,
            keys.map(key => questionLabels[key]), keys.map(key => incidentAnswers[key].trim())]);
        }
        await connection.query("COMMIT");
        console.log("GUARD_RESPONSES_SAVED");
        // Operational evidence is acknowledged without waiting for optional AI processing.
        return res.json({ status: "ok", incidentId, responsesSaved: true, responseCount: 3 });
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally {
        connection.release();
      }
    }

    // 2) Περνάμε το log στον Assistant για περίληψη / δομημένη καταγραφή
    const permittedEvent = "Panic button activated via Aegis Link Web App (Noctua Core). Guard confirmed real incident.";
    if (message !== permittedEvent) return res.status(422).json({status:"error",code:"AI_OPERATIONAL_CONTENT_NOT_PERMITTED"});
    // Existing optional AI receives only a generic event, not identities, answers or SOPs.
    const assistantLog = await processIncidentLog(permittedEvent);

    return res.json({
      status: 'ok',
      assistantLog
    });
  } catch (err) {
    if (err.name === 'QuestionnaireError' && Number.isInteger(err.status) && err.status >= 400 && err.status <= 503 && /^[A-Z_]{3,70}$/.test(err.code || '')) {
      return res.status(err.status).json({status: 'error', code: err.code, recoverable: err.status === 503, responsesSaved: false});
    }
    console.error("INCIDENT_LOG_REQUEST_FAILED");
    return res
      .status(500)
      .json({ error: 'Server error while processing incident.' });
  }
});

// --------------------------------------------------
// ACTIVE ADMINS
// --------------------------------------------------

app.get("/admin/active", requireAuth, async (req, res) => {
  try {
    const isSystemOwner =
      req.auth.role === "system_owner";

          await closeExpiredTemporaryAdminSessions({
      isSystemOwner,
      companyId: req.auth.company_id,
    });

    const result = await pool.query(
      `
      SELECT DISTINCT ON (ads.username)
        ads.username,
        ads.role,
        ads.login_time,
        ads.last_seen,
        COALESCE(
          u.access_mode,
          'standard'
        ) AS access_mode,
        u.temporary_access_started_at,
        u.access_expires_at,
        (
          COALESCE(
            u.access_mode,
            'standard'
          ) = $3
        ) AS is_temporary
      FROM admin_sessions ads
      INNER JOIN users u
        ON u.id = ads.user_id
      WHERE ads.is_active = true
        AND ads.last_seen >
          NOW() - INTERVAL '90 seconds'
        AND (
          COALESCE(
            u.access_mode,
            'standard'
          ) <> $3
          OR (
            u.status = 'active'
            AND u.temporary_access_revoked_at IS NULL
            AND (
              u.access_expires_at IS NULL
              OR u.access_expires_at > NOW()
            )
          )
        )
        AND (
          $1::boolean = true
          OR ads.company_id = $2
        )
      ORDER BY
        ads.username,
        ads.last_seen DESC
      `,
      [
        isSystemOwner,
        req.auth.company_id,
        ACCESS_MODE_READ_ONLY,
      ]
    );

        const temporaryGuardPreviewResult =
      await pool.query(
        `
        SELECT DISTINCT ON (g.username)
          g.id AS guard_id,
          g.username,
          g.full_name,
          g.role,
          gs.login_time,
          gs.last_heartbeat AS last_seen,
          g.access_mode,
          g.temporary_access_started_at,
          g.access_expires_at,
          true AS is_temporary,
          'guard_web_app' AS preview_surface
        FROM guard_sessions gs
        INNER JOIN guards g
          ON g.id = gs.guard_id
        INNER JOIN sites s
          ON s.id = gs.site_id
        WHERE gs.logout_time IS NULL
          AND gs.last_heartbeat >
            NOW() - INTERVAL '90 seconds'
          AND g.active = true
          AND g.access_mode = $3
          AND g.temporary_access_revoked_at IS NULL
          AND (
            g.access_expires_at IS NULL
            OR g.access_expires_at > NOW()
          )
          AND (
            $1::boolean = true
            OR s.company_id = $2
          )
        ORDER BY
          g.username,
          gs.last_heartbeat DESC
        `,
        [
          isSystemOwner,
          req.auth.company_id,
          ACCESS_MODE_READ_ONLY,
        ]
      );

    return res.json({
      status: "ok",
      admins: result.rows,
      temporary_guard_previews:
        temporaryGuardPreviewResult.rows,
    });
  } catch (err) {
    console.error("Active admins error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

// --------------------------------------------------
// ADMIN HEARTBEAT
// --------------------------------------------------

app.post("/admin/heartbeat", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `
      UPDATE admin_sessions
      SET last_seen = NOW()
      WHERE id = $1
        AND user_id = $2
        AND is_active = true
      RETURNING id, last_seen
      `,
      [
        req.auth.session_id,
        req.auth.user_id,
      ]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        status: "error",
        message: "Active session not found",
      });
    }

    return res.json({
      status: "ok",
      last_seen: result.rows[0].last_seen,
      tenant_context: {
        tenant_context_active: req.auth.tenant_context_active,
        tenant_context_mode: req.auth.tenant_context_mode,
        tenant_context_can_mutate: req.auth.tenant_context_can_mutate,
        tenant_context_elevated_until: req.auth.tenant_context_elevated_until,
        tenant_context_company_status: req.auth.tenant_context_company_status,
      },
    });
  } catch (err) {
    console.error("Admin heartbeat error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

// --------------------------------------------------
// ADMIN LOGOUT
// --------------------------------------------------

app.post("/admin/logout", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `
      UPDATE admin_sessions
SET
  is_active = false,
  logout_time = NOW(),
  session_duration_seconds =
    EXTRACT(EPOCH FROM (NOW() - login_time))::int,
  session_end_reason = 'logout'
      WHERE id = $1
        AND user_id = $2
        AND is_active = true
      RETURNING
        id,
        logout_time,
        session_duration_seconds
      `,
      [req.auth.session_id, req.auth.user_id]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        status: "error",
        message: "Active session not found",
      });
    }

    return res.json({
      status: "ok",
      logout_time: result.rows[0].logout_time,
      session_duration_seconds:
        result.rows[0].session_duration_seconds,
    });
  } catch (err) {
    console.error("Admin logout error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

// --------------------------------------------------
// ADMIN LOGIN HISTORY
// --------------------------------------------------

app.get(
  "/admin/sessions/history",
  requireAuth,
  async (req, res) => {
    try {
      const { user, from, to, active } = req.query;

      const isSystemOwner =
        false;

        await closeExpiredTemporaryAdminSessions({
  isSystemOwner,
  companyId: req.auth.effective_company_id,
});

      let query = `
        SELECT
          CONCAT('dashboard:', ads.id) AS session_key,
          ads.id,
          'dashboard' AS surface,
          ads.username,
          ads.role,
          ads.login_time,
          ads.last_seen,
          ads.logout_time,
          ads.is_active,
          ads.session_duration_seconds,
          ads.session_end_reason,
          COALESCE(
            u.access_mode,
            'standard'
          ) AS access_mode,
          u.temporary_access_label,
          u.temporary_access_started_at,
          u.access_expires_at,
          u.temporary_access_revoked_at,
          (
            COALESCE(
              u.access_mode,
              'standard'
            ) = $3
          ) AS is_temporary,
          (
            ads.is_active = true
            AND ads.last_seen >
              NOW() - INTERVAL '90 seconds'
            AND (
              COALESCE(
                u.access_mode,
                'standard'
              ) <> $3
              OR (
                u.status = 'active'
                AND u.temporary_access_revoked_at
                  IS NULL
                AND (
                  u.access_expires_at IS NULL
                  OR u.access_expires_at > NOW()
                )
              )
            )
          ) AS is_currently_online
        FROM admin_sessions ads
        LEFT JOIN users u
          ON u.id = ads.user_id
        WHERE (
          $1::boolean IS FALSE
          AND ads.company_id = $2
        )
      `;

      const values = [
        isSystemOwner,
        req.auth.effective_company_id,
        ACCESS_MODE_READ_ONLY,
      ];

      if (user) {
        values.push(user);

        query += `
          AND ads.username = $${values.length}
        `;
      }

      if (from) {
        values.push(from);

        query += `
          AND COALESCE(
            ads.logout_time,
            ads.last_seen,
            ads.login_time
          ) >= $${values.length}::date
        `;
      }

      if (to) {
        values.push(to);

        query += `
          AND COALESCE(
            ads.logout_time,
            ads.last_seen,
            ads.login_time
          ) < (
            $${values.length}::date
            + INTERVAL '1 day'
          )
        `;
      }

      query += `
        ORDER BY ads.login_time DESC
      `;

      const result = await pool.query(
        query,
        values
      );

      let guardQuery = `
        SELECT
          CONCAT('guard_web_app:', gs.id) AS session_key,
          gs.id,
          'guard_web_app' AS surface,
          g.username,
          'guard' AS role,
          gs.login_time AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens') AS login_time,
          gs.last_heartbeat AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens') AS last_seen,
          gs.logout_time AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens') AS logout_time,
          (gs.logout_time IS NULL) AS is_active,
          GREATEST(
            0,
            FLOOR(EXTRACT(EPOCH FROM (
              COALESCE(gs.logout_time, gs.last_heartbeat, gs.login_time)
              - gs.login_time
            )))::int
          ) AS session_duration_seconds,
          CASE
            WHEN gs.status = 'logged_out' THEN 'logout'
            WHEN gs.status = 'temporary_access_expired' THEN 'temporary_access_expired'
            WHEN gs.status = 'temporary_access_revoked' THEN 'temporary_access_revoked'
            WHEN gs.status = 'auto_closed' THEN 'auto_closed'
            WHEN gs.logout_time IS NOT NULL THEN 'closed'
            WHEN gs.last_heartbeat <=
              (NOW() AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens'))
              - INTERVAL '90 seconds'
            THEN 'stale'
            ELSE NULL
          END AS session_end_reason,
          g.access_mode,
          g.temporary_access_label,
          g.temporary_access_started_at,
          g.access_expires_at,
          g.temporary_access_revoked_at,
          true AS is_temporary,
          (
            gs.logout_time IS NULL
            AND gs.last_heartbeat >
              (NOW() AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens'))
              - INTERVAL '90 seconds'
            AND g.active = true
            AND g.temporary_access_revoked_at IS NULL
            AND (
              g.access_expires_at IS NULL
              OR g.access_expires_at > NOW()
            )
          ) AS is_currently_online
        FROM guard_sessions gs
        INNER JOIN guards g ON g.id = gs.guard_id
        INNER JOIN sites s ON s.id = gs.site_id
        INNER JOIN companies c ON c.id = s.company_id
        WHERE s.company_id = $1
          AND g.access_mode = $2
      `;

      const guardValues = [
        req.auth.effective_company_id,
        ACCESS_MODE_READ_ONLY,
      ];

      if (user) {
        guardValues.push(user);
        guardQuery += ` AND g.username = $${guardValues.length}`;
      }

      if (from) {
        guardValues.push(from);
        guardQuery += `
          AND COALESCE(gs.logout_time, gs.last_heartbeat, gs.login_time)
            >= $${guardValues.length}::date
        `;
      }

      if (to) {
        guardValues.push(to);
        guardQuery += `
          AND COALESCE(gs.logout_time, gs.last_heartbeat, gs.login_time)
            < ($${guardValues.length}::date + INTERVAL '1 day')
        `;
      }

      const guardResult = await pool.query(guardQuery, guardValues);
      let sessions = [...result.rows, ...guardResult.rows]
        .sort((left, right) =>
          new Date(right.login_time).getTime() - new Date(left.login_time).getTime()
        );

      if (active === "true" || active === "false") {
        const activeFilter = active === "true";
        sessions = sessions.filter(
          (session) => session.is_currently_online === activeFilter
        );
      }

      return res.json({
        status: "ok",
        sessions,
      });
    } catch (err) {
      console.error("Admin session history error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);


// --------------------------------------------------
// ADMIN LOGIN EXPORT CSV
// --------------------------------------------------

app.get(
  "/admin/sessions/export",
  requireAuth,
  async (req, res) => {
    try {
      const { from, to } = req.query;

      const isSystemOwner =
        false;

        await closeExpiredTemporaryAdminSessions({
  isSystemOwner,
  companyId: req.auth.effective_company_id,
});

      const companyTimezone =
        await getCompanyTimezone(
          req.auth.effective_company_id
        );

      let query = `
        SELECT
          CONCAT('dashboard:', ads.id) AS session_key,
          ads.id,
          'dashboard' AS surface,
          ads.username,
          ads.role,
          ads.login_time,
          ads.last_seen,
          ads.logout_time,
          ads.is_active,
          ads.session_duration_seconds,
          ads.session_end_reason,
          COALESCE(
            u.access_mode,
            'standard'
          ) AS access_mode,
          u.temporary_access_label,
          u.temporary_access_started_at,
          u.access_expires_at,
          u.temporary_access_revoked_at,
          (
            COALESCE(
              u.access_mode,
              'standard'
            ) = $3
          ) AS is_temporary,
          (
            ads.is_active = true
            AND ads.last_seen >
              NOW() - INTERVAL '90 seconds'
            AND (
              COALESCE(
                u.access_mode,
                'standard'
              ) <> $3
              OR (
                u.status = 'active'
                AND u.temporary_access_revoked_at
                  IS NULL
                AND (
                  u.access_expires_at IS NULL
                  OR u.access_expires_at > NOW()
                )
              )
            )
          ) AS is_currently_online
        FROM admin_sessions ads
        LEFT JOIN users u
          ON u.id = ads.user_id
        WHERE (
          $1::boolean IS FALSE
          AND ads.company_id = $2
        )
      `;

      const values = [
        isSystemOwner,
        req.auth.effective_company_id,
        ACCESS_MODE_READ_ONLY,
      ];

      if (from) {
        values.push(from);

        query += `
          AND COALESCE(
            ads.logout_time,
            ads.last_seen,
            ads.login_time
          ) >= $${values.length}::date
        `;
      }

      if (to) {
        values.push(to);

        query += `
          AND COALESCE(
            ads.logout_time,
            ads.last_seen,
            ads.login_time
          ) < (
            $${values.length}::date
            + INTERVAL '1 day'
          )
        `;
      }

      query += `
        ORDER BY ads.login_time DESC
      `;

      const result = await pool.query(
        query,
        values
      );

      let guardQuery = `
        SELECT
          CONCAT('guard_web_app:', gs.id) AS session_key,
          gs.id,
          'guard_web_app' AS surface,
          g.username,
          'guard' AS role,
          gs.login_time AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens') AS login_time,
          gs.last_heartbeat AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens') AS last_seen,
          gs.logout_time AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens') AS logout_time,
          (gs.logout_time IS NULL) AS is_active,
          GREATEST(
            0,
            FLOOR(EXTRACT(EPOCH FROM (
              COALESCE(gs.logout_time, gs.last_heartbeat, gs.login_time)
              - gs.login_time
            )))::int
          ) AS session_duration_seconds,
          CASE
            WHEN gs.status = 'logged_out' THEN 'logout'
            WHEN gs.status = 'temporary_access_expired' THEN 'temporary_access_expired'
            WHEN gs.status = 'temporary_access_revoked' THEN 'temporary_access_revoked'
            WHEN gs.status = 'auto_closed' THEN 'auto_closed'
            WHEN gs.logout_time IS NOT NULL THEN 'closed'
            WHEN gs.last_heartbeat <=
              (NOW() AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens'))
              - INTERVAL '90 seconds'
            THEN 'stale'
            ELSE NULL
          END AS session_end_reason,
          g.access_mode,
          g.temporary_access_label,
          g.temporary_access_started_at,
          g.access_expires_at,
          g.temporary_access_revoked_at,
          true AS is_temporary,
          (
            gs.logout_time IS NULL
            AND gs.last_heartbeat >
              (NOW() AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Europe/Athens'))
              - INTERVAL '90 seconds'
            AND g.active = true
            AND g.temporary_access_revoked_at IS NULL
            AND (
              g.access_expires_at IS NULL
              OR g.access_expires_at > NOW()
            )
          ) AS is_currently_online
        FROM guard_sessions gs
        INNER JOIN guards g ON g.id = gs.guard_id
        INNER JOIN sites s ON s.id = gs.site_id
        INNER JOIN companies c ON c.id = s.company_id
        WHERE s.company_id = $1
          AND g.access_mode = $2
      `;

      const guardValues = [
        req.auth.effective_company_id,
        ACCESS_MODE_READ_ONLY,
      ];

      if (from) {
        guardValues.push(from);
        guardQuery += `
          AND COALESCE(gs.logout_time, gs.last_heartbeat, gs.login_time)
            >= $${guardValues.length}::date
        `;
      }

      if (to) {
        guardValues.push(to);
        guardQuery += `
          AND COALESCE(gs.logout_time, gs.last_heartbeat, gs.login_time)
            < ($${guardValues.length}::date + INTERVAL '1 day')
        `;
      }

      const guardResult = await pool.query(guardQuery, guardValues);
      const sessions = [...result.rows, ...guardResult.rows]
        .sort((left, right) =>
          new Date(right.login_time).getTime() - new Date(left.login_time).getTime()
        );

      const dateFields = [
        "login_time",
        "last_seen",
        "logout_time",
        "temporary_access_started_at",
        "access_expires_at",
        "temporary_access_revoked_at",
      ];

      sessions.forEach((row) => {
        dateFields.forEach((field) => {
          row[field] = row[field]
            ? new Date(row[field]).toLocaleString(
                "el-GR",
                {
                  timeZone: companyTimezone,
                }
              )
            : "";
        });
      });

      const escapeCsvValue = (value) => {
        if (
          value === null ||
          value === undefined
        ) {
          return "";
        }

        const text = String(value);

        if (/[;"\r\n]/.test(text)) {
          return `"${text.replace(
            /"/g,
            '""'
          )}"`;
        }

        return text;
      };

      const headers = [
        "surface",
        "username",
        "role",
        "access_mode",
        "is_temporary",
        "temporary_access_label",
        "login_time",
        "last_seen",
        "logout_time",
        "is_active",
        "is_currently_online",
        "session_duration_seconds",
        "session_end_reason",
        "temporary_access_started_at",
        "access_expires_at",
        "temporary_access_revoked_at",
      ];

      const csvRows = sessions.map(
        (row) =>
          headers
            .map((header) =>
              escapeCsvValue(row[header])
            )
            .join(";")
      );

      const csv =
        `${headers.join(";")}\n` +
        `${csvRows.join("\n")}\n`;

      res.setHeader(
        "Content-Type",
        "text/csv; charset=utf-8"
      );

      res.setHeader(
        "Content-Disposition",
        "attachment; filename=admin_sessions.csv"
      );

      return res.send(csv);
    } catch (err) {
      console.error("Admin session export error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

// ---------------------------------------------------------------------
// GreekSMS API route
// ---------------------------------------------------------------------
app.post('/send-sms', requireAuth, async (req, res) => {
  try {
    if (!isSystemOwner(req.auth)) {
      return res.status(403).json({
        status: "error",
        message: "Forbidden",
      });
    }
    const { phone, message } = req.body;

    if (!phone || !message) {
      return res.status(400).json({ error: 'Phone and message are required' });
    }

    const response = await fetch('https://www.greecesms.gr/api/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GREEK_SMS_API_KEY}`
      },
      body: JSON.stringify({
        to: phone,
        message: message,
        sender: process.env.GREEK_SMS_SENDER_ID
      })
    });

    const data = await response.json();
    return res.json({ status: 'ok', data });

    console.log("PDF RAW FIRST ROW:");
console.log("BACKEND_SERVER_JS_DIAG_004");

console.log("PDF FIRST 10 scheduled_at:");
console.log("BACKEND_SERVER_JS_DIAG_005");

  } catch (error) {
    console.error("SMS Error:", {code: /^[0-9A-Z]{5}$/.test(error?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(error?.code) ? error.code : 'INTERNAL'});
    return res.status(500).json({ error: 'SMS sending failed' });
  }
});

// --- Health check για το webapp (NO CACHE) ---
app.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.status(200).json({ status: 'ok' });
});

// ----------------------------------------------------------
// ADMIN USERS MANAGEMENT
// ----------------------------------------------------------

app.get("/admin/users", requireAuth, async (req, res) => {
  try {
    const {
      companyId,
      error,
    } = resolveAdminUsersCompanyScope(req);

    if (error) {
      return res.status(400).json({
        status: "error",
        message: error,
      });
    }

    const result = await pool.query(
      `
      SELECT
        id,
        full_name,
        username,
        email,
        secondary_email,
        phone,
        mobile_phone,
        backup_phone,
        role,
        (SELECT ur.role_id FROM user_dashboard_roles ur WHERE ur.user_id = users.id) AS role_id,
        COALESCE((SELECT r.code FROM user_dashboard_roles ur JOIN dashboard_roles r ON r.id=ur.role_id WHERE ur.user_id=users.id), role) AS role_code,
        COALESCE((SELECT r.name FROM user_dashboard_roles ur JOIN dashboard_roles r ON r.id=ur.role_id WHERE ur.user_id=users.id),
          CASE WHEN role='guard' THEN 'Legacy Dashboard Role' ELSE role END) AS role_name,
        (role = 'guard' AND NOT EXISTS (SELECT 1 FROM user_dashboard_roles ur WHERE ur.user_id=users.id)) AS is_legacy_role,
        status,
        must_change_password,
        company_id,
        created_at
      FROM users
WHERE company_id = $1
  AND access_mode = 'standard'
ORDER BY id ASC
      `,
      [companyId]
    );

    return res.json({
      status: "ok",
      company_id: companyId,
      users: req.auth.is_system_owner
        ? result.rows
        : result.rows.filter((user) => !user.is_legacy_role),
    });
  } catch (err) {
    console.error("Fetch admin users error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

app.get("/admin/users/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const userId = Number(id);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({
        status: "error",
        message: "Invalid user id",
      });
    }

    const {
      companyId,
      error,
    } = resolveAdminUsersCompanyScope(req);

    if (error) {
      return res.status(400).json({
        status: "error",
        message: error,
      });
    }

    const result = await pool.query(
      `
      SELECT
        id,
        full_name,
        username,
        email,
        secondary_email,
        phone,
        mobile_phone,
        backup_phone,
        role,
        (SELECT ur.role_id FROM user_dashboard_roles ur WHERE ur.user_id = users.id) AS role_id,
        COALESCE((SELECT r.code FROM user_dashboard_roles ur JOIN dashboard_roles r ON r.id=ur.role_id WHERE ur.user_id=users.id), role) AS role_code,
        COALESCE((SELECT r.name FROM user_dashboard_roles ur JOIN dashboard_roles r ON r.id=ur.role_id WHERE ur.user_id=users.id),
          CASE WHEN role='guard' THEN 'Legacy Dashboard Role' ELSE role END) AS role_name,
        (role = 'guard' AND NOT EXISTS (SELECT 1 FROM user_dashboard_roles ur WHERE ur.user_id=users.id)) AS is_legacy_role,
        status,
        must_change_password,
        company_id,
        created_at
      FROM users
WHERE id = $1
  AND company_id = $2
  AND access_mode = 'standard'
      `,
      [userId, companyId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "User not found",
      });
    }

    if (result.rows[0].is_legacy_role && !req.auth.is_system_owner) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    return res.json({
      status: "ok",
      company_id: companyId,
      user: result.rows[0],
    });
  } catch (err) {
    console.error("Fetch admin user error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

app.post("/admin/users", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const { full_name, username, email, secondary_email, phone, mobile_phone,
      backup_phone, role = "viewer", role_id, status = "active", company_id } = req.body;
    const normalizedFullName = typeof full_name === "string" ? full_name.trim() : "";
    const normalizedUsername = typeof username === "string" ? username.trim() : "";
    if (!normalizedFullName || !normalizedUsername) {
      return res.status(400).json({ status: "error", message: "full_name and username are required" });
    }
    if (!["active", "inactive"].includes(status)) {
      return res.status(400).json({ status: "error", message: "Invalid user status" });
    }

    const targetRole = await resolveAssignableDashboardRole(client, role_id || role, "viewer");
    if (!targetRole || targetRole.code === "guard") {
      return res.status(400).json({ status: "error", message: "Invalid Dashboard role" });
    }
    if (!req.auth.is_system_owner && targetRole.code === "system_owner") {
      return res.status(403).json({ status: "error", message: "Only the System Owner can assign System Owner" });
    }

    const targetCompanyId = req.auth.effective_company_id;
    if (req.auth.is_system_owner && company_id != null && Number(company_id) !== Number(targetCompanyId)) {
      return res.status(403).json({ status: "error", code: "TENANT_SCOPE_REQUIRED" });
    }
    if (req.auth.tenant_context_active && targetRole.code === "system_owner") {
      return res.status(403).json({ status: "error", code: "PLATFORM_ROLE_UNAVAILABLE_IN_TENANT" });
    }
    const companyResult = await client.query(`SELECT id FROM companies WHERE id=$1`, [targetCompanyId]);
    if (!companyResult.rows.length) return res.status(404).json({ status: "error", message: "Company not found" });

    const temporaryPassword = crypto.randomBytes(9).toString("base64").replace(/[+/=]/g, "").slice(0, 12);
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO users (full_name,username,email,secondary_email,phone,mobile_phone,backup_phone,
         role,status,company_id,password_hash,must_change_password,created_at)
       VALUES($1,$2,NULLIF($3,''),NULLIF($4,''),NULLIF($5,''),NULLIF($6,''),NULLIF($7,''),$8,$9,$10,$11,TRUE,NOW())
       RETURNING id,full_name,username,email,secondary_email,phone,mobile_phone,backup_phone,role,status,
         must_change_password,company_id,created_at`,
      [normalizedFullName, normalizedUsername, email, secondary_email, phone, mobile_phone, backup_phone,
        targetRole.code, status, targetCompanyId, passwordHash]
    );
    const user = result.rows[0];
    await client.query(`INSERT INTO user_dashboard_roles(user_id,role_id,assigned_by) VALUES($1,$2,$3)`,
      [user.id, targetRole.id, req.auth.user_id]);
    await recordRbacAudit(client, { type: "USER_ROLE_ASSIGNED", actorUserId: req.auth.user_id,
      targetUserId: user.id, roleId: targetRole.id, companyId: targetCompanyId,
      after: { role_code: targetRole.code } });
    await client.query("COMMIT");
    return res.status(201).json({ status: "ok", message: "User created successfully",
      temporary_password: temporaryPassword,
      user: { ...user, role_id: targetRole.id, role_code: targetRole.code, role_name: targetRole.name } });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Create admin user error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    if (err.code === "23505") return res.status(409).json({ status: "error", message: "Username already exists" });
    return res.status(500).json({ status: "error", message: "The request could not be completed." });
  } finally { client.release(); }
});

app.put("/admin/users/:id", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ status: "error", message: "Invalid user id" });
    const { full_name, username, email, secondary_email, phone, mobile_phone, backup_phone,
      role, role_id, status } = req.body;
    if (status && !["active", "inactive"].includes(status)) return res.status(400).json({ status: "error", message: "Invalid user status" });
    const { companyId, error } = resolveAdminUsersCompanyScope(req);
    if (error) return res.status(400).json({ status: "error", message: error });

    await client.query("BEGIN");
    const currentResult = await client.query(
      `SELECT u.*, ur.role_id, r.code AS role_code, r.name AS role_name
       FROM users u LEFT JOIN user_dashboard_roles ur ON ur.user_id=u.id
       LEFT JOIN dashboard_roles r ON r.id=ur.role_id
       WHERE u.id=$1 AND u.company_id=$2 FOR UPDATE OF u`, [userId, companyId]
    );
    const current = currentResult.rows[0];
    if (!current) { await client.query("ROLLBACK"); return res.status(404).json({ status: "error", message: "User not found" }); }
    if (!req.auth.is_system_owner && (current.role_code === "system_owner" || current.role === "system_owner")) {
      await client.query("ROLLBACK");
      return res.status(403).json({ status: "error", message: "Only the System Owner can manage a System Owner" });
    }

    const requestedRole = role_id || role;
    const targetRole = requestedRole ? await resolveAssignableDashboardRole(client, requestedRole) :
      (current.role_id ? await resolveAssignableDashboardRole(client, current.role_id) : null);
    if (requestedRole && (!targetRole || targetRole.code === "guard")) {
      await client.query("ROLLBACK");
      return res.status(400).json({ status: "error", message: "Invalid Dashboard role" });
    }
    if (!req.auth.is_system_owner && targetRole?.code === "system_owner") {
      await client.query("ROLLBACK");
      return res.status(403).json({ status: "error", message: "Only the System Owner can assign System Owner" });
    }
    if (req.auth.tenant_context_active &&
        (targetRole?.code === "system_owner" || current.role_code === "system_owner")) {
      await client.query("ROLLBACK");
      return res.status(403).json({ status: "error", code: "PLATFORM_ROLE_UNAVAILABLE_IN_TENANT" });
    }

    const removesSystemOwner = (current.role_code === "system_owner" || current.role === "system_owner") &&
      (targetRole?.code !== "system_owner" || status === "inactive");
    if (removesSystemOwner) {
      const ownerCount = await client.query(
        `SELECT COUNT(*)::int AS count FROM users u JOIN user_dashboard_roles ur ON ur.user_id=u.id
         JOIN dashboard_roles r ON r.id=ur.role_id WHERE r.code='system_owner' AND u.status='active'`
      );
      if (ownerCount.rows[0].count <= 1) {
        await client.query("ROLLBACK");
        return res.status(409).json({ status: "error", message: "The last active System Owner cannot be removed or deactivated" });
      }
    }

    const canonicalRole = targetRole?.code || current.role;
    const result = await client.query(
      `UPDATE users SET full_name=COALESCE(NULLIF($1,''),full_name), username=COALESCE(NULLIF($2,''),username),
         email=NULLIF($3,''), secondary_email=NULLIF($4,''), phone=NULLIF($5,''), mobile_phone=NULLIF($6,''),
         backup_phone=NULLIF($7,''), role=$8, status=COALESCE(NULLIF($9,''),status), updated_at=NOW()
       WHERE id=$10 RETURNING id,full_name,username,email,secondary_email,phone,mobile_phone,backup_phone,
         role,status,must_change_password,company_id,created_at,updated_at`,
      [full_name, username, email, secondary_email, phone, mobile_phone, backup_phone,
        canonicalRole, status, userId]
    );
    if (targetRole && Number(current.role_id) !== Number(targetRole.id)) {
      await client.query(
        `INSERT INTO user_dashboard_roles(user_id,role_id,assigned_by,assigned_at) VALUES($1,$2,$3,NOW())
         ON CONFLICT(user_id) DO UPDATE SET role_id=EXCLUDED.role_id, assigned_by=EXCLUDED.assigned_by, assigned_at=NOW()`,
        [userId, targetRole.id, req.auth.user_id]
      );
      await recordRbacAudit(client, { type: current.role_id ? "USER_ROLE_CHANGED" : "USER_ROLE_ASSIGNED",
        actorUserId: req.auth.user_id, targetUserId: userId, roleId: targetRole.id, companyId,
        before: { role_id: current.role_id, role_code: current.role_code || current.role },
        after: { role_id: targetRole.id, role_code: targetRole.code } });
    }
    await dashboardRbac.revokeAuthorizationSessions(client, [userId]);
    await client.query("COMMIT");
    return res.json({ status: "ok", message: "User updated successfully",
      user: { ...result.rows[0], role_id: targetRole?.id || null, role_code: canonicalRole, role_name: targetRole?.name || "Legacy Dashboard Role" } });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Update admin user error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    if (err.code === "23505") return res.status(409).json({ status: "error", message: "Username already exists" });
    return res.status(500).json({ status: "error", message: "The request could not be completed." });
  } finally { client.release(); }
});

const ACCESS_MODE_READ_ONLY = "read_only";

const READ_ONLY_SAFE_METHODS = new Set([
  "GET",
  "HEAD",
  "OPTIONS",
]);

const READ_ONLY_ADMIN_MUTATION_ALLOWLIST = new Set([
  "/admin/heartbeat",
  "/admin/logout",
]);

const READ_ONLY_GUARD_MUTATION_ALLOWLIST = new Set([
  "/guard/heartbeat",
  "/guard/logout",
  "/runtime",
]);

function getRequestPath(req) {
  return (req.originalUrl || req.url || "").split("?")[0];
}

function isTemporaryAccessExpired(accessExpiresAt) {
  if (!accessExpiresAt) {
    return false;
  }

  return new Date(accessExpiresAt).getTime() <= Date.now();
}

function getTemporaryAccountStatus({
  enabled,
  revokedAt,
  startedAt,
  expiresAt,
  activationDeadline,
  expiryReason,
}) {
  if (expiryReason === "activation_deadline_missed") {
    return "auto_expired";
  }

  if (expiryReason === "manual_revoked" || !enabled || revokedAt) {
    return "revoked";
  }

  if (
    expiryReason === "access_period_completed" ||
    isTemporaryAccessExpired(expiresAt)
  ) {
    return "expired";
  }

  if (
    !startedAt &&
    activationDeadline &&
    isTemporaryAccessExpired(activationDeadline)
  ) {
    return "auto_expired";
  }

  if (startedAt) {
    return "active";
  }

  return "pending";
}

function getTemporaryExpiryMessage(expiryReason) {
  if (expiryReason === "activation_deadline_missed") {
    return "Preview access expired. These credentials were not activated within 14 days.";
  }

  if (expiryReason === "manual_revoked") {
    return "Preview access was revoked by the system owner.";
  }

  return "Preview access expired. The access period has been completed.";
}

function getTemporaryStatusReason(status) {
  switch (status) {
    case "auto_expired":
      return "Never activated within 14 days";
    case "expired":
      return "48-hour access period completed";
    case "revoked":
      return "Manually revoked by system owner";
    case "active":
      return "48-hour access period active";
    default:
      return "Available for first activation within 14 days";
  }
}

async function refreshTemporaryAccessExpirations() {
  for (const tableName of ["users", "guards"]) {
    await pool.query(`
      UPDATE ${tableName}
      SET
        temporary_access_expiry_reason = CASE
          WHEN temporary_access_started_at IS NULL
            AND temporary_access_activation_deadline <= NOW()
          THEN 'activation_deadline_missed'
          ELSE 'access_period_completed'
        END,
        temporary_access_auto_expired_at = COALESCE(
          temporary_access_auto_expired_at,
          CASE
            WHEN temporary_access_started_at IS NULL
            THEN temporary_access_activation_deadline
            ELSE access_expires_at
          END
        )
      WHERE access_mode = 'read_only'
        AND temporary_access_expiry_reason IS NULL
        AND temporary_access_revoked_at IS NULL
        AND (
          (
            temporary_access_started_at IS NULL
            AND temporary_access_activation_deadline IS NOT NULL
            AND temporary_access_activation_deadline <= NOW()
          )
          OR (
            access_expires_at IS NOT NULL
            AND access_expires_at <= NOW()
          )
        )
    `);
  }
}

async function closeExpiredTemporaryAdminSessions({
  isSystemOwner,
  companyId,
}) {
  await pool.query(
    `
    UPDATE admin_sessions AS ads
    SET
      is_active = false,
      logout_time = COALESCE(
        ads.logout_time,
        u.access_expires_at
      ),
      session_duration_seconds = COALESCE(
        ads.session_duration_seconds,
        GREATEST(
          0,
          EXTRACT(
            EPOCH FROM (
              u.access_expires_at
              - ads.login_time
            )
          )::int
        )
      ),
      session_end_reason = COALESCE(
        ads.session_end_reason,
        'temporary_access_expired'
      )
    FROM users u
    WHERE u.id = ads.user_id
      AND ads.is_active = true
      AND u.access_mode = $1
      AND u.access_expires_at IS NOT NULL
      AND u.access_expires_at <= NOW()
      AND (
        $2::boolean = true
        OR ads.company_id = $3
      )
    `,
    [
      ACCESS_MODE_READ_ONLY,
      isSystemOwner,
      companyId,
    ]
  );
}

function blockReadOnlyMutation(
  req,
  res,
  accessMode,
  allowlist
) {
  if (accessMode !== ACCESS_MODE_READ_ONLY) {
    return false;
  }

  if (READ_ONLY_SAFE_METHODS.has(req.method)) {
    return false;
  }

  if (allowlist.has(getRequestPath(req))) {
    return false;
  }

  res.status(403).json({
    status: "error",
    code: "READ_ONLY_ACCESS",
    message: "This temporary account has read-only access",
  });

  return true;
}

function createTemporaryAccessPassword() {
  return `A${crypto.randomBytes(12).toString("base64url")}7!`;
}

function normalizeTemporaryAccessUsername(
  value,
  fallback
) {
  const normalized =
    typeof value === "string"
      ? value.trim().toLowerCase()
      : fallback;

  if (!/^[a-z0-9._-]{3,50}$/.test(normalized)) {
    return null;
  }

  return normalized;
}

async function resolveAvailableTemporaryUsername(
  client,
  tableName,
  preferredUsername,
  suffix
) {
  if (!["users", "guards"].includes(tableName)) {
    throw new Error(
      "Unsupported temporary access account type"
    );
  }

  const existing = await client.query(
    `SELECT 1
     FROM ${tableName}
     WHERE username = $1
     LIMIT 1`,
    [preferredUsername]
  );

  if (existing.rows.length === 0) {
    return preferredUsername;
  }

  return `${preferredUsername}.${suffix}`;
}

async function activateTemporaryUserAccess(user) {
  if (
    user.access_mode !== ACCESS_MODE_READ_ONLY ||
    !user.temporary_access_duration_hours
  ) {
    return user;
  }

  await refreshTemporaryAccessExpirations();

  const result = await pool.query(
    `
    UPDATE users
    SET
      temporary_access_started_at = COALESCE(
        temporary_access_started_at,
        NOW()
      ),
      access_expires_at = COALESCE(
        access_expires_at,
        COALESCE(temporary_access_started_at, NOW())
          + temporary_access_duration_hours * INTERVAL '1 hour'
      )
    WHERE id = $1
      AND temporary_access_expiry_reason IS NULL
    RETURNING
      access_mode,
      temporary_access_duration_hours,
      temporary_access_started_at,
      access_expires_at,
      temporary_access_activation_deadline,
      temporary_access_expiry_reason,
      temporary_access_auto_expired_at
    `,
    [user.id]
  );

  if (result.rows.length > 0) {
    return { ...user, ...result.rows[0] };
  }

  const current = await pool.query(
    `SELECT * FROM users WHERE id = $1 LIMIT 1`,
    [user.id]
  );

  return { ...user, ...current.rows[0] };
}

async function activateTemporaryGuardAccess(guard) {
  if (
    guard.access_mode !== ACCESS_MODE_READ_ONLY ||
    !guard.temporary_access_duration_hours
  ) {
    return guard;
  }

  await refreshTemporaryAccessExpirations();

  const result = await pool.query(
    `
    UPDATE guards
    SET
      temporary_access_started_at = COALESCE(
        temporary_access_started_at,
        NOW()
      ),
      access_expires_at = COALESCE(
        access_expires_at,
        COALESCE(temporary_access_started_at, NOW())
          + temporary_access_duration_hours * INTERVAL '1 hour'
      )
    WHERE id = $1
      AND temporary_access_expiry_reason IS NULL
    RETURNING
      access_mode,
      temporary_access_duration_hours,
      temporary_access_started_at,
      access_expires_at,
      temporary_access_activation_deadline,
      temporary_access_expiry_reason,
      temporary_access_auto_expired_at
    `,
    [guard.id]
  );

  if (result.rows.length > 0) {
    return { ...guard, ...result.rows[0] };
  }

  const current = await pool.query(
    `SELECT * FROM guards WHERE id = $1 LIMIT 1`,
    [guard.id]
  );

  return { ...guard, ...current.rows[0] };
}

const INVALID_ACCOUNT_PASSWORD_HASH =
  "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

function sendAuthenticationThrottle(res, throttle) {
  res.setHeader("Retry-After", String(throttle.retryAfterSeconds));
  return res.status(429).json({
    status: "error",
    code: "AUTH_THROTTLED",
    message: "Too many login attempts. Try again later.",
    retry_after_seconds: throttle.retryAfterSeconds,
  });
}

async function rejectInvalidCredentials(req, res, surface, username, accountId) {
  const throttle = await authProtection.recordFailure(
    req,
    surface,
    username,
    accountId
  );

  if (throttle.throttled) {
    return sendAuthenticationThrottle(res, throttle);
  }

  return res.status(401).json({
    status: "error",
    message: "Invalid username or password.",
  });
}

app.post("/auth/login", async (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        status: "error",
        message: "Username and password are required",
      });
    }

    const existingThrottle = await authProtection.getThrottle(
      req,
      "dashboard",
      username
    );

    if (existingThrottle) {
      return sendAuthenticationThrottle(res, {
        retryAfterSeconds: existingThrottle.retry_after_seconds,
      });
    }

    const userResult = await pool.query(
      `
      SELECT
        u.id,
        u.full_name,
        u.username,
        u.email,
        u.role,
        u.status,
        u.company_id,
        u.password_hash,
        u.must_change_password,
        u.authorization_version,
u.access_mode,
u.temporary_access_duration_hours,
u.temporary_access_started_at,
u.access_expires_at,
u.temporary_access_activation_deadline,
u.temporary_access_expiry_reason,
u.temporary_access_auto_expired_at,
c.name AS company_name,
        c.status AS company_status,
        c.tenant_type
      FROM users u
      LEFT JOIN companies c
        ON c.id = u.company_id
      WHERE u.username = $1
      `,
      [username]
    );

    if (userResult.rows.length === 0) {
      await bcrypt.compare(password, INVALID_ACCOUNT_PASSWORD_HASH);
      return rejectInvalidCredentials(
        req,
        res,
        "dashboard",
        username,
        null
      );
    }

    let user = userResult.rows[0];

    const validPassword = await bcrypt.compare(
      password,
      user.password_hash
    );

    if (!validPassword) {
      return rejectInvalidCredentials(
        req,
        res,
        "dashboard",
        username,
        user.id
      );
    }

    await authProtection.recordSuccess(
      req,
      "dashboard",
      username,
      user.id
    );

    if (user.status !== "active") {
      return res.status(403).json({
        status: "error",
        message: "User account is inactive",
      });
    }

    if (!user.company_id) {
      return res.status(403).json({
        status: "error",
        message: "User is not assigned to a company",
      });
    }

    if (!user.company_name) {
      return res.status(403).json({
        status: "error",
        message: "User company was not found",
      });
    }

    if (
      user.role !== "system_owner" &&
      !["pilot", "active"].includes(user.company_status)
    ) {
      return res.status(403).json({
        status: "error",
        message: "Company account is not active",
      });
    }

    user = await activateTemporaryUserAccess(user);

if (
  user.temporary_access_expiry_reason ||
  isTemporaryAccessExpired(user.access_expires_at)
) {
  await pool.query(
    `
    UPDATE admin_sessions AS ads
    SET
      is_active = false,
      logout_time = COALESCE(
        ads.logout_time,
        u.access_expires_at
      ),
      session_duration_seconds = COALESCE(
        ads.session_duration_seconds,
        GREATEST(
          0,
          EXTRACT(
            EPOCH FROM (
              u.access_expires_at
              - ads.login_time
            )
          )::int
        )
      ),
      session_end_reason = COALESCE(
        ads.session_end_reason,
        'temporary_access_expired'
      )
    FROM users u
    WHERE ads.user_id = $1
      AND u.id = ads.user_id
      AND ads.is_active = true
    `,
    [user.id]
  );

  return res.status(403).json({
    status: "error",
    code: "TEMPORARY_ACCESS_EXPIRED",
    expiry_reason:
      user.temporary_access_expiry_reason ||
      "access_period_completed",
    message: getTemporaryExpiryMessage(
      user.temporary_access_expiry_reason
    ),
  });
}

    const authorization = await dashboardRbac.resolveAuthorization({
      user_id: user.id,
      role: user.role,
      authorization_version: user.authorization_version,
    });

    const sessionToken = crypto.randomBytes(32).toString("hex");

    const sessionResult = await pool.query(
      `
      WITH company_gate AS (
        SELECT login_company.status
        FROM companies login_company
        WHERE login_company.id = $4
        FOR SHARE
      )
      INSERT INTO admin_sessions (
        user_id,
        username,
        role,
        company_id,
        session_token,
        login_time,
        last_seen,
        is_active
      )
      SELECT
        $1,
        $2,
        $3::text,
        $4,
        $5,
        NOW(),
        NOW(),
        true
      FROM company_gate
      WHERE $3::text = 'system_owner'
         OR company_gate.status IN ('active', 'pilot')
      RETURNING
        id,
        user_id,
        username,
        role,
        company_id,
        session_token,
        login_time,
        last_seen,
        is_active
      `,
      [
        user.id,
        user.username,
        user.role,
        user.company_id,
        sessionToken,
      ]
    );

    if (sessionResult.rows.length === 0) {
      return res.status(403).json({
        status: "error",
        code: "COMPANY_INACTIVE",
        message: "Company account is not active",
      });
    }

    const session = sessionResult.rows[0];

    return res.json({
      status: "ok",
      message: "Login successful",

      session: {
        id: session.id,
        token: session.session_token,
        login_time: session.login_time,
      },

      user: {
        id: user.id,
        full_name: user.full_name,
        username: user.username,
        email: user.email,
        role: user.role,
        role_id: authorization.role_id,
        role_code: authorization.role_code,
        role_name: authorization.role_name,
        permissions: authorization.permissions,
        legacy_role: authorization.legacy_role,
        company_id: user.company_id,
        company_name: user.company_name,
        company_status: user.company_status,
        tenant_type: user.tenant_type,
        access_scope:
          user.role === "system_owner"
            ? "platform"
            : "company",
        must_change_password: user.must_change_password,
        access_mode: user.access_mode,
temporary_access_started_at:
  user.temporary_access_started_at,
access_expires_at: user.access_expires_at,
temporary_access_activation_deadline:
  user.temporary_access_activation_deadline,
temporary_access_expiry_reason:
  user.temporary_access_expiry_reason,
      },
    });
  } catch (err) {
    console.error("Admin login error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

function resolveAdminUsersCompanyScope(req) {
  // The client cannot select the operational tenant via a query parameter.
  return { companyId: req.auth.effective_company_id, error: null };
}

// ----------------------------------------------------------
// AUTHENTICATED SESSION CONTEXT
// ----------------------------------------------------------

async function requireAuth(req, res, next) {
  try {
    const authorization = req.headers.authorization || "";

    if (!authorization.startsWith("Bearer ")) {
      return res.status(401).json({
        status: "error",
        message: "Authentication required",
      });
    }

    const sessionToken = authorization.slice(7).trim();

    if (!sessionToken) {
      return res.status(401).json({
        status: "error",
        message: "Authentication required",
      });
    }

    const result = await pool.query(
      `
      SELECT
        ads.id AS session_id,
        ads.user_id,
        ads.session_token,
        ads.login_time,
        ads.last_seen,
        ads.is_active,
        ads.tenant_context_company_id,
        ads.tenant_context_mode,
        ads.tenant_context_started_at,
        ads.tenant_context_elevated_at,
        ads.tenant_context_elevated_until,
        ads.tenant_context_reason,
        tenant_company.name AS tenant_context_company_name,
        tenant_company.status AS tenant_context_company_status,

        u.full_name,
        u.username,
        u.email,
        u.role,
        u.authorization_version,
        u.must_change_password,
        u.status AS user_status,
u.company_id,
u.access_mode,
u.temporary_access_started_at,
u.access_expires_at,
u.temporary_access_expiry_reason,

c.name AS company_name,
        c.status AS company_status,
        c.tenant_type

      FROM admin_sessions ads

      INNER JOIN users u
        ON u.id = ads.user_id

      LEFT JOIN companies c
        ON c.id = u.company_id
      LEFT JOIN companies tenant_company
        ON tenant_company.id = ads.tenant_context_company_id

      WHERE ads.session_token = $1
        AND ads.is_active = true
      `,
      [sessionToken]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        status: "error",
        code: "AUTH_SESSION_INVALID",
        message: "The Dashboard session is no longer active.",
      });
    }

    const auth = result.rows[0];

    if (auth.user_status !== "active") {
      return res.status(403).json({
        status: "error",
        message: "User account is inactive",
      });
    }

    if (
      auth.temporary_access_expiry_reason ||
      isTemporaryAccessExpired(auth.access_expires_at)
    ) {
  if (
    !auth.temporary_access_expiry_reason &&
    isTemporaryAccessExpired(auth.access_expires_at)
  ) {
    await pool.query(
      `
      UPDATE users
      SET
        temporary_access_expiry_reason = 'access_period_completed',
        temporary_access_auto_expired_at = COALESCE(
          temporary_access_auto_expired_at,
          access_expires_at
        )
      WHERE id = $1
        AND access_mode = $2
        AND temporary_access_expiry_reason IS NULL
      `,
      [auth.user_id, ACCESS_MODE_READ_ONLY]
    );
  }

  await pool.query(
    `
    UPDATE admin_sessions AS ads
    SET
      is_active = false,
      logout_time = COALESCE(
        ads.logout_time,
        u.access_expires_at
      ),
      session_duration_seconds = COALESCE(
        ads.session_duration_seconds,
        GREATEST(
          0,
          EXTRACT(
            EPOCH FROM (
              u.access_expires_at
              - ads.login_time
            )
          )::int
        )
      ),
      session_end_reason = COALESCE(
        ads.session_end_reason,
        'temporary_access_expired'
      )
    FROM users u
    WHERE ads.id = $1
      AND u.id = ads.user_id
      AND ads.is_active = true
    `,
    [auth.session_id]
  );

  return res.status(403).json({
    status: "error",
    code: "TEMPORARY_ACCESS_EXPIRED",
    expiry_reason:
      auth.temporary_access_expiry_reason ||
      "access_period_completed",
    message: getTemporaryExpiryMessage(
      auth.temporary_access_expiry_reason
    ),
  });
}

    if (!auth.company_id) {
      return res.status(403).json({
        status: "error",
        message: "User is not assigned to a company",
      });
    }

    if (!auth.company_name) {
      return res.status(403).json({
        status: "error",
        message: "User company was not found",
      });
    }

    if (
      auth.role !== "system_owner" &&
      !["pilot", "active"].includes(auth.company_status)
    ) {
      return res.status(403).json({
        status: "error",
        message: "Company account is not active",
      });
    }

    req.auth = {
      session_id: auth.session_id,
      user_id: auth.user_id,
      full_name: auth.full_name,
      username: auth.username,
      email: auth.email,
      role: auth.role,
authorization_version: auth.authorization_version,
must_change_password: auth.must_change_password,
access_mode: auth.access_mode,
temporary_access_started_at:
  auth.temporary_access_started_at,
access_expires_at: auth.access_expires_at,
temporary_access_expiry_reason:
  auth.temporary_access_expiry_reason,
company_id: auth.company_id,
      company_name: auth.company_name,
      company_status: auth.company_status,
      tenant_type: auth.tenant_type,
      access_scope:
        auth.role === "system_owner"
          ? "platform"
          : "company",
    };

    if (auth.tenant_context_company_id && auth.role !== "system_owner") {
      return res.status(403).json({ status: "error", code: "INVALID_TENANT_CONTEXT" });
    }
    Object.assign(req.auth, resolveTenantContext(auth));
    req.auth.tenant_context_reason = auth.tenant_context_reason;
    if (auth.role === "system_owner" && auth.tenant_context_company_id &&
        auth.tenant_context_mode === "administrative" && !req.auth.tenant_context_can_mutate) {
      const auditClient = await pool.connect();
      try {
        await auditClient.query("BEGIN");
        const expired = await auditClient.query(
          `UPDATE admin_sessions SET tenant_context_mode='read_only',
             tenant_context_elevated_at=NULL, tenant_context_elevated_until=NULL,
             tenant_context_reason=NULL
           WHERE id=$1 AND tenant_context_mode='administrative'
             AND (tenant_context_elevated_until<=NOW() OR
               NOT EXISTS (SELECT 1 FROM companies c WHERE c.id=tenant_context_company_id
                 AND c.status IN ('active','pilot')))
           RETURNING tenant_context_company_id`, [auth.session_id]);
        if (expired.rows.length) {
          await recordTenantAudit(auditClient, req.auth, "TENANT_ADMIN_ACCESS_EXPIRED",
            auth.tenant_context_company_id, req.method, req.path, 200, "read_only", auth.tenant_context_reason);
        }
        await auditClient.query("COMMIT");
      } catch (error) {
        await auditClient.query("ROLLBACK").catch(() => {});
        throw error;
      } finally { auditClient.release(); }
    }
    const requestPath = getRequestPath(req);
    if (await enforceTenantContextBoundary(req, res, pool, requestPath)) return;

    if (enforceDashboardPasswordChange(req, res)) {
      return;
    }

    Object.assign(
      req.auth,
      await dashboardRbac.resolveAuthorization(req.auth)
    );

    if (
  blockReadOnlyMutation(
    req,
    res,
    req.auth.access_mode,
    READ_ONLY_ADMIN_MUTATION_ALLOWLIST
  )
) {
  return;
}

    await dashboardRbac.enforceRequestPermission(req, res, async () => {
      if (await enforceOperationalSiteAccess(req, res, pool)) return;
      next();
    });
  } catch (err) {
    console.error("Authentication middleware error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
}

async function requireGuardAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith("Bearer ")) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized",
      });
    }

    const sessionToken = authHeader.substring(7);

    const result = await pool.query(
  `
  SELECT
    gs.id AS session_id,
    gs.guard_id,
    s.company_id,
    s.status AS site_status,
    assigned_site.status AS assigned_site_status,
    gs.site_id,
    gs.scheduled_shift_start,
    gs.scheduled_shift_end,
    gs.scheduled_shift_label,
    g.full_name,
g.role,
g.access_mode,
g.temporary_access_started_at,
g.access_expires_at,
g.temporary_access_expiry_reason,
c.status AS company_status
  FROM guard_sessions gs
  JOIN guards g
    ON g.id = gs.guard_id
  JOIN sites assigned_site ON assigned_site.id=g.site_id
  JOIN sites s
    ON s.id = gs.site_id
  JOIN companies c
    ON c.id = s.company_id
  WHERE
    gs.session_token = $1
    AND gs.logout_time IS NULL
    AND COALESCE(g.must_change_password, FALSE) = FALSE
    AND (
      g.access_mode <> 'standard'
      OR gs.scheduled_shift_end IS NULL
      OR gs.scheduled_shift_end + INTERVAL '15 minutes'
         > (NOW() AT TIME ZONE 'Europe/Athens')
    )
  LIMIT 1
  `,
  [sessionToken]
);

    if (result.rows.length === 0) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized",
      });
    }

    const guardAuth = result.rows[0];
    if ((guardAuth.site_status === "archived" || guardAuth.assigned_site_status === "archived") && req.path !== "/guard/logout") return archivedSiteResponse(res);
    if (guardAuth.site_status === "inactive" && req.path !== "/guard/logout") return res.status(403).json({status:"error",code:"SITE_INACTIVE",message:"Site must be explicitly activated before operational use."});

if (!["active", "pilot"].includes(guardAuth.company_status)) {
  return res.status(403).json({
    status: "error",
    code: "COMPANY_INACTIVE",
    message: "Company account is not active",
  });
}

if (
  guardAuth.temporary_access_expiry_reason ||
  isTemporaryAccessExpired(guardAuth.access_expires_at)
) {
  if (
    !guardAuth.temporary_access_expiry_reason &&
    isTemporaryAccessExpired(guardAuth.access_expires_at)
  ) {
    await pool.query(
      `
      UPDATE guards
      SET
        temporary_access_expiry_reason = 'access_period_completed',
        temporary_access_auto_expired_at = COALESCE(
          temporary_access_auto_expired_at,
          access_expires_at
        )
      WHERE id = $1
        AND access_mode = $2
        AND temporary_access_expiry_reason IS NULL
      `,
      [guardAuth.guard_id, ACCESS_MODE_READ_ONLY]
    );
  }

  await pool.query(
    `
    UPDATE guard_sessions
    SET
      logout_time = CASE WHEN set_config('aegis.guard_logout_basis','database-session@'||md5(current_query()),true) IS NOT NULL THEN NOW() END,
      status = 'temporary_access_expired',
      last_heartbeat = NOW()
    WHERE id = $1
      AND logout_time IS NULL
    `,
    [guardAuth.session_id]
  );

  return res.status(403).json({
    status: "error",
    code: "TEMPORARY_ACCESS_EXPIRED",
    expiry_reason:
      guardAuth.temporary_access_expiry_reason ||
      "access_period_completed",
    message: getTemporaryExpiryMessage(
      guardAuth.temporary_access_expiry_reason
    ),
  });
}

req.guard = guardAuth;

if (
  blockReadOnlyMutation(
    req,
    res,
    req.guard.access_mode,
    READ_ONLY_GUARD_MUTATION_ALLOWLIST
  )
) {
  return;
}

next();
  } catch (err) {
    console.error("Guard auth failed:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "Authentication failed",
    });
  }
}

// ----------------------------------------------------------
// AUTH CONTEXT TEST
// ----------------------------------------------------------

app.use(createTenantContextRouter({ pool, requireAuth }));

registerGuardOperationalRoutes({app,pool,requireAuth,service:guardOperationalService});

const { registerSiteAnalyticsRoutes } = require("./operations/site-analytics");

registerSiteAnalyticsRoutes({ app, pool, requireAuth });

const { registerSiteAnalyticsTrendRoutes } = require("./operations/site-analytics-trend");
registerSiteAnalyticsTrendRoutes({ app, pool, requireAuth });

const { registerSiteAnalyticsPunctualityRoutes } = require("./operations/site-analytics-punctuality");
registerSiteAnalyticsPunctualityRoutes({ app, pool, requireAuth });

const { registerSiteAnalyticsCoverageRoutes } = require("./operations/site-analytics-coverage");
registerSiteAnalyticsCoverageRoutes({ app, pool, requireAuth });

const { registerSiteAnalyticsPatrolRoutes } = require("./operations/site-analytics-patrols");
registerSiteAnalyticsPatrolRoutes({ app, pool, requireAuth });

const { registerSiteAnalyticsIncidentRoutes } = require("./operations/site-analytics-incidents");
registerSiteAnalyticsIncidentRoutes({ app, pool, requireAuth });

const { registerSiteAnalyticsWorkloadRoutes } = require("./operations/site-analytics-workload");
registerSiteAnalyticsWorkloadRoutes({ app, pool, requireAuth });

const { registerSiteAnalyticsReportRoutes } = require("./reports/site-analytics-report");
registerSiteAnalyticsReportRoutes({ app, pool, requireAuth });

app.get("/auth/context", requireAuth, async (req, res) => {
  return res.json({
    status: "ok",
    auth: req.auth,
  });
});

// ----------------------------------------------------------
// TEMPORARY READ-ONLY PREVIEW ACCESS
// ----------------------------------------------------------

app.get(
  "/admin/temporary-access",
  requireAuth,
  async (req, res) => {
    try {
      if (!req.auth.is_system_owner) {
        return res.status(403).json({
          status: "error",
          message:
            "Only the system owner can manage temporary access",
        });
      }

      await refreshTemporaryAccessExpirations();

      const [usersResult, guardsResult] =
        await Promise.all([
          pool.query(
            `
            SELECT
              u.id,
              u.username,
              u.company_id,
              u.status,
              u.temporary_access_group_id,
              u.temporary_access_label,
              u.temporary_access_duration_hours,
              u.temporary_access_started_at,
              u.access_expires_at,
              u.temporary_access_activation_deadline,
              u.temporary_access_expiry_reason,
              u.temporary_access_auto_expired_at,
              u.temporary_access_revoked_at,
              c.name AS company_name
            FROM users u
            JOIN companies c
              ON c.id = u.company_id
            WHERE u.access_mode = $1
              AND u.company_id = $2
              AND u.temporary_access_group_id IS NOT NULL
            ORDER BY u.created_at DESC
            `,
            [ACCESS_MODE_READ_ONLY, req.auth.effective_company_id]
          ),

          pool.query(
            `
            SELECT
              g.id,
              g.username,
              g.site_id,
              g.active,
              g.temporary_access_group_id,
              g.temporary_access_started_at,
              g.access_expires_at,
              g.temporary_access_activation_deadline,
              g.temporary_access_expiry_reason,
              g.temporary_access_auto_expired_at,
              g.temporary_access_revoked_at,
              s.name AS site_name
            FROM guards g
            JOIN sites s
              ON s.id = g.site_id
            WHERE g.access_mode = $1
              AND s.company_id = $2
              AND g.temporary_access_group_id IS NOT NULL
            `,
            [ACCESS_MODE_READ_ONLY, req.auth.effective_company_id]
          ),
        ]);

      const guardsByGroup = new Map(
        guardsResult.rows.map((guard) => [
          guard.temporary_access_group_id,
          guard,
        ])
      );

      const temporaryAccess =
        usersResult.rows.map((user) => {
          const guard =
            guardsByGroup.get(
              user.temporary_access_group_id
            ) || null;

          const dashboardStatus =
            getTemporaryAccountStatus({
              enabled: user.status === "active",
              revokedAt:
                user.temporary_access_revoked_at,
              startedAt:
                user.temporary_access_started_at,
              expiresAt: user.access_expires_at,
              activationDeadline:
                user.temporary_access_activation_deadline,
              expiryReason:
                user.temporary_access_expiry_reason,
            });

          const webAppStatus = guard
            ? getTemporaryAccountStatus({
                enabled: guard.active === true,
                revokedAt:
                  guard.temporary_access_revoked_at,
                startedAt:
                  guard.temporary_access_started_at,
                expiresAt: guard.access_expires_at,
                activationDeadline:
                  guard.temporary_access_activation_deadline,
                expiryReason:
                  guard.temporary_access_expiry_reason,
              })
            : "revoked";

          const accountStatuses = [
            dashboardStatus,
            webAppStatus,
          ];

          const accessStatus =
            accountStatuses.includes("active")
              ? "active"
              : accountStatuses.includes("pending")
              ? "pending"
              : accountStatuses.every(
                  (status) => status === "revoked"
                )
              ? "revoked"
              : "expired";

          return {
            group_id:
              user.temporary_access_group_id,
            label: user.temporary_access_label,
            company_id: user.company_id,
            company_name: user.company_name,
            site_id: guard?.site_id || null,
            site_name: guard?.site_name || null,
            duration_hours:
              user.temporary_access_duration_hours,
            status: accessStatus,

            dashboard: {
              user_id: user.id,
              username: user.username,
              started_at:
                user.temporary_access_started_at,
              expires_at: user.access_expires_at,
              activation_deadline:
                user.temporary_access_activation_deadline,
              expiry_reason:
                user.temporary_access_expiry_reason,
              auto_expired_at:
                user.temporary_access_auto_expired_at,
              status_reason:
                getTemporaryStatusReason(dashboardStatus),
              status: dashboardStatus,
            },

            web_app: guard
              ? {
                  guard_id: guard.id,
                  username: guard.username,
                  started_at:
                    guard.temporary_access_started_at,
                  expires_at:
                    guard.access_expires_at,
                  activation_deadline:
                    guard.temporary_access_activation_deadline,
                  expiry_reason:
                    guard.temporary_access_expiry_reason,
                  auto_expired_at:
                    guard.temporary_access_auto_expired_at,
                  status_reason:
                    getTemporaryStatusReason(webAppStatus),
                  status: webAppStatus,
                }
              : null,
          };
        });

      return res.json({
        status: "ok",
        temporary_access: temporaryAccess,
      });
    } catch (err) {
      console.error("Temporary access list error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message:
          "Unable to load temporary access",
      });
    }
  }
);

app.post(
  "/admin/temporary-access",
  requireAuth,
  async (req, res) => {
    const client = await pool.connect();

    try {
      if (!req.auth.is_system_owner) {
        return res.status(403).json({
          status: "error",
          message:
            "Only the system owner can create temporary access",
        });
      }

      const siteId = Number(req.body.site_id);

      const durationHours = Number(
        req.body.duration_hours ?? 48
      );

      const label =
        typeof req.body.label === "string" &&
        req.body.label.trim()
          ? req.body.label.trim().slice(0, 120)
          : "External Preview";

      if (!Number.isInteger(siteId) || siteId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "A valid site_id is required",
        });
      }

      if (
        !Number.isInteger(durationHours) ||
        durationHours < 1 ||
        durationHours > 168
      ) {
        return res.status(400).json({
          status: "error",
          message:
            "duration_hours must be between 1 and 168",
        });
      }

      const preferredDashboardUsername =
        normalizeTemporaryAccessUsername(
          req.body.dashboard_username,
          "preview.dashboard"
        );

      const preferredGuardUsername =
        normalizeTemporaryAccessUsername(
          req.body.guard_username,
          "preview.guard"
        );

      if (
        !preferredDashboardUsername ||
        !preferredGuardUsername
      ) {
        return res.status(400).json({
          status: "error",
          message:
            "Temporary usernames contain invalid characters",
        });
      }

      await client.query("BEGIN");

      const siteResult = await client.query(
        `
        SELECT
          s.id,
          s.name,
          s.company_id,
          c.name AS company_name
        FROM sites s
        JOIN companies c
          ON c.id = s.company_id
        WHERE s.id = $1 AND s.company_id = $2
        LIMIT 1
        `,
        [siteId, req.auth.effective_company_id]
      );

      if (siteResult.rows.length === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      const site = siteResult.rows[0];
      const supervisorRoleResult = await client.query(
        `SELECT id, code
         FROM dashboard_roles
         WHERE code = 'supervisor'
           AND is_active = TRUE
         LIMIT 1`
      );

      if (supervisorRoleResult.rows.length === 0) {
        const error = new Error("Active Supervisor role is unavailable");
        error.code = "SUPERVISOR_ROLE_UNAVAILABLE";
        throw error;
      }

      const supervisorRole = supervisorRoleResult.rows[0];
      const groupId = crypto.randomUUID();
      const usernameSuffix = groupId.slice(0, 8);

      const dashboardUsername =
        await resolveAvailableTemporaryUsername(
          client,
          "users",
          preferredDashboardUsername,
          usernameSuffix
        );

      const guardUsername =
        await resolveAvailableTemporaryUsername(
          client,
          "guards",
          preferredGuardUsername,
          usernameSuffix
        );

      const dashboardPassword =
        createTemporaryAccessPassword();

      const guardPassword =
        createTemporaryAccessPassword();

      const [
        dashboardPasswordHash,
        guardPasswordHash,
      ] = await Promise.all([
        bcrypt.hash(dashboardPassword, 10),
        bcrypt.hash(guardPassword, 10),
      ]);

      const userResult = await client.query(
        `
        INSERT INTO users (
          full_name,
          username,
          role,
          status,
          company_id,
          password_hash,
          must_change_password,
          access_mode,
          temporary_access_duration_hours,
          temporary_access_group_id,
          temporary_access_label,
          temporary_access_activation_deadline,
          created_at
        )
        VALUES (
          $1,
          $2,
          'supervisor',
          'active',
          $3,
          $4,
          false,
          $5,
          $6,
          $7,
          $8,
          NOW() + INTERVAL '14 days',
          NOW()
        )
        RETURNING
          id,
          username
        `,
        [
          `${label} - Dashboard`,
          dashboardUsername,
          site.company_id,
          dashboardPasswordHash,
          ACCESS_MODE_READ_ONLY,
          durationHours,
          groupId,
          label,
        ]
      );

      await client.query(
        `INSERT INTO user_dashboard_roles (user_id, role_id, assigned_by)
         VALUES ($1, $2, $3)`,
        [userResult.rows[0].id, supervisorRole.id, req.auth.user_id]
      );

      await client.query(
        `INSERT INTO dashboard_rbac_audit_events (
           event_type, actor_user_id, target_user_id, role_id,
           company_id, before_state, after_state
         )
         VALUES (
           'USER_ROLE_ASSIGNED', $1, $2, $3, $4, NULL,
           jsonb_build_object(
             'role_code', $5::text,
             'source', 'temporary_preview_creation',
             'access_mode', $6::text
           )
         )`,
        [
          req.auth.user_id,
          userResult.rows[0].id,
          supervisorRole.id,
          site.company_id,
          supervisorRole.code,
          ACCESS_MODE_READ_ONLY,
        ]
      );

      const guardResult = await client.query(
        `
        INSERT INTO guards (
          full_name,
          username,
          role,
          site_id,
          active,
          password_hash,
          access_mode,
          temporary_access_duration_hours,
          temporary_access_group_id,
          temporary_access_label,
          temporary_access_activation_deadline,
          created_at
        )
        VALUES (
          $1,
          $2,
          'guard',
          $3,
          true,
          $4,
          $5,
          $6,
          $7,
          $8,
          NOW() + INTERVAL '14 days',
          NOW()
        )
        RETURNING
          id,
          username
        `,
        [
          `${label} - Guard`,
          guardUsername,
          site.id,
          guardPasswordHash,
          ACCESS_MODE_READ_ONLY,
          durationHours,
          groupId,
          label,
        ]
      );

      await client.query("COMMIT");

      return res.status(201).json({
        status: "ok",
        message:
          "Temporary preview access created",
        starts_on_first_login: true,
        activation_deadline_days: 14,
        group_id: groupId,
        label,
        duration_hours: durationHours,

        company: {
          id: site.company_id,
          name: site.company_name,
        },

        site: {
          id: site.id,
          name: site.name,
        },

        credentials: {
          dashboard: {
            user_id: userResult.rows[0].id,
            username:
              userResult.rows[0].username,
            password: dashboardPassword,
          },

          web_app: {
            guard_id: guardResult.rows[0].id,
            username:
              guardResult.rows[0].username,
            password: guardPassword,
          },
        },
      });
    } catch (err) {
      await client
        .query("ROLLBACK")
        .catch(() => {});

      console.error("Temporary access creation error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      if (err.code === "23505") {
        return res.status(409).json({
          status: "error",
          message:
            "A temporary username already exists",
        });
      }

      if (err.code === "SUPERVISOR_ROLE_UNAVAILABLE") {
        return res.status(503).json({
          status: "error",
          code: "SUPERVISOR_ROLE_UNAVAILABLE",
          message:
            "Temporary access cannot be created because the Supervisor role is unavailable",
        });
      }

      return res.status(500).json({
        status: "error",
        message:
          "Unable to create temporary access",
      });
    } finally {
      client.release();
    }
  }
);

app.post(
  "/admin/temporary-access/:groupId/revoke",
  requireAuth,
  async (req, res) => {
    const client = await pool.connect();

    try {
      if (!req.auth.is_system_owner) {
        return res.status(403).json({
          status: "error",
          message:
            "Only the system owner can revoke temporary access",
        });
      }

      const { groupId } = req.params;

      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          groupId
        )
      ) {
        return res.status(400).json({
          status: "error",
          message:
            "Invalid temporary access group id",
        });
      }

      const ownership = await client.query(
        `SELECT 1 FROM users WHERE temporary_access_group_id=$1
           AND access_mode='read_only' AND company_id=$2`,
        [groupId, req.auth.effective_company_id]);
      if (!ownership.rows.length) return res.status(404).json({ status: "error", message: "Temporary access was not found" });

      await client.query("BEGIN");

      const usersResult = await client.query(
        `
        UPDATE users
        SET
          status = 'inactive',
          temporary_access_revoked_at = NOW(),
          temporary_access_expiry_reason = 'manual_revoked',
          updated_at = NOW()
        WHERE temporary_access_group_id = $1
          AND access_mode = $2
        RETURNING id
        `,
        [groupId, ACCESS_MODE_READ_ONLY]
      );

      const guardsResult = await client.query(
        `
        UPDATE guards
        SET
          active = false,
          temporary_access_revoked_at = NOW(),
          temporary_access_expiry_reason = 'manual_revoked'
        WHERE temporary_access_group_id = $1
          AND access_mode = $2
        RETURNING id
        `,
        [groupId, ACCESS_MODE_READ_ONLY]
      );

      if (
        usersResult.rows.length === 0 &&
        guardsResult.rows.length === 0
      ) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          status: "error",
          message:
            "Temporary access was not found",
        });
      }

      if (usersResult.rows.length > 0) {
        await client.query(
          `
                    UPDATE admin_sessions AS ads
          SET
            is_active = false,
            logout_time = COALESCE(
              ads.logout_time,
              CASE
                WHEN
                  u.access_expires_at IS NOT NULL
                  AND u.access_expires_at <= NOW()
                THEN u.access_expires_at
                ELSE NOW()
              END
            ),
            session_duration_seconds = COALESCE(
              ads.session_duration_seconds,
              GREATEST(
                0,
                EXTRACT(
                  EPOCH FROM (
                    CASE
                      WHEN
                        u.access_expires_at IS NOT NULL
                        AND u.access_expires_at <= NOW()
                      THEN u.access_expires_at
                      ELSE NOW()
                    END
                    - ads.login_time
                  )
                )::int
              )
            ),
            session_end_reason =
              CASE
                WHEN
                  u.access_expires_at IS NOT NULL
                  AND u.access_expires_at <= NOW()
                THEN 'temporary_access_expired'
                ELSE 'temporary_access_revoked'
              END
          FROM users u
          WHERE ads.user_id = ANY($1::int[])
            AND u.id = ads.user_id
            AND ads.is_active = true
          `,
          [
            usersResult.rows.map(
              (row) => row.id
            ),
          ]
        );
      }

      if (guardsResult.rows.length > 0) {
        await client.query(
          `
          UPDATE guard_sessions
          SET
            logout_time = CASE WHEN set_config('aegis.guard_logout_basis','database-session@'||md5(current_query()),true) IS NOT NULL THEN NOW() END,
            last_heartbeat = NOW(),
            status =
              'temporary_access_revoked'
          WHERE guard_id = ANY($1::int[])
            AND logout_time IS NULL
          `,
          [
            guardsResult.rows.map(
              (row) => row.id
            ),
          ]
        );
      }

      await client.query("COMMIT");

      return res.json({
        status: "ok",
        message:
          "Temporary access revoked",
        group_id: groupId,
      });
    } catch (err) {
      await client
        .query("ROLLBACK")
        .catch(() => {});

      console.error("Temporary access revoke error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message:
          "Unable to revoke temporary access",
      });
    } finally {
      client.release();
    }
  }
);

// ----------------------------------------------------------
// USER PASSWORD MANAGEMENT
// ----------------------------------------------------------

app.put("/admin/users/:id/reset-password", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const userId = Number(id);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({
        status: "error",
        message: "Invalid user id"
      });
    }

    const {
      companyId,
      error
    } = resolveAdminUsersCompanyScope(req);

    if (error) {
      return res.status(400).json({
        status: "error",
        message: error
      });
    }

    const temporaryPassword = crypto
      .randomBytes(9)
      .toString("base64")
      .replace(/[+/=]/g, "")
      .slice(0, 12);

    const passwordHash = await bcrypt.hash(
      temporaryPassword,
      10
    );

    const result = await resetDashboardUserPassword({
      pool,
      userId,
      companyId,
      actorUserId: req.auth.user_id,
      actorIsSystemOwner: req.auth.is_system_owner,
      passwordHash,
      invalidateUser: dashboardRbac.invalidateUser,
    });

    return res.json({
      status: "ok",
      message: "Password reset successfully",
      temporary_password: temporaryPassword,
      revoked_session_count: result.revokedSessionCount,
      user: result.user
    });
  } catch (err) {
    console.error("User reset password error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(err.statusCode || 500).json({
      status: "error",
      message: err.statusCode && err.statusCode < 500 ? err.message : "Unable to reset password"
    });
  }
});

app.post("/auth/change-password", requireAuth, async (req, res) => {
  try {
    const authenticatedUserId = Number(req.auth.user_id);
    const { current_password, new_password } = req.body;

    const user = await changeDashboardPassword({
      pool,
      bcrypt,
      userId: authenticatedUserId,
      currentPassword: current_password,
      newPassword: new_password,
      invalidateUser: dashboardRbac.invalidateUser,
    });

    return res.json({
      status: "ok",
      message: "Password changed successfully",
      user,
    });
  } catch (err) {
    console.error("Change password error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(err.statusCode || 500).json({
      status: "error",
      message: err.statusCode && err.statusCode < 500 ? err.message : "Unable to change password",
    });
  }
});

function pad2(value) {
  return String(value).padStart(2, "0");
}

const { SHIFT_LOGIN_GRACE_MINUTES } = require('./operations/guard-shift-punctuality');

function parseTimeToMinutes(value) {
  if (!value || !value.includes(":")) return null;

  const [hour, minute] = value.split(":").map(Number);

  if (
    Number.isNaN(hour) ||
    Number.isNaN(minute) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }

  return hour * 60 + minute;
}

function shiftDatePlusDays(year, month, day, offsetDays) {
  const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  d.setUTCDate(d.getUTCDate() + offsetDays);

  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function toPgTimestamp(dateParts, timeValue) {
  const [hour, minute] = timeValue.split(":").map(Number);

  return `${dateParts.year}-${pad2(dateParts.month)}-${pad2(dateParts.day)} ${pad2(hour)}:${pad2(minute)}:00`;
}

function getAthensDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Athens",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const get = (type) => Number(parts.find((p) => p.type === type).value);

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
  };
}

function getScheduledShiftFromRules(shiftRules, date = new Date()) {
  const rules =
    typeof shiftRules === "string" ? JSON.parse(shiftRules || "{}") : shiftRules;

  const shifts = Array.isArray(rules?.shifts) ? rules.shifts : [];

  if (shifts.length === 0) return null;

  const { year, month, day, hour, minute } = getAthensDateParts(date);
  const currentMinutes = hour * 60 + minute;

  const today = { year, month, day };
  const yesterday = shiftDatePlusDays(year, month, day, -1);
  const tomorrow = shiftDatePlusDays(year, month, day, 1);

  // A login made during the handover window belongs to the upcoming shift,
  // even while the previous shift is still in progress.
  const upcomingShift = shifts
    .map((shift) => {
      const startMinutes = parseTimeToMinutes(shift.start);
      const endMinutes = parseTimeToMinutes(shift.end);

      if (
        startMinutes === null ||
        endMinutes === null ||
        startMinutes === endMinutes
      ) {
        return null;
      }

      const minutesUntilStart =
        (startMinutes - currentMinutes + 1440) % 1440;

      if (minutesUntilStart > SHIFT_LOGIN_GRACE_MINUTES) {
        return null;
      }

      const startDate =
        startMinutes < currentMinutes && minutesUntilStart > 0
          ? tomorrow
          : today;
      const endDate =
        startMinutes > endMinutes
          ? shiftDatePlusDays(
              startDate.year,
              startDate.month,
              startDate.day,
              1
            )
          : startDate;

      return {
        minutesUntilStart,
        start: toPgTimestamp(startDate, shift.start),
        end: toPgTimestamp(endDate, shift.end),
        label: `${shift.start}–${shift.end}`,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.minutesUntilStart - b.minutesUntilStart)[0];

  if (upcomingShift) {
    return {
      start: upcomingShift.start,
      end: upcomingShift.end,
      label: upcomingShift.label,
    };
  }

  for (const shift of shifts) {
    const startMinutes = parseTimeToMinutes(shift.start);
    const endMinutes = parseTimeToMinutes(shift.end);

    if (startMinutes === null || endMinutes === null) continue;

    const label = `${shift.start}–${shift.end}`;

    // Same-day shift, e.g. 07:00–15:00
    if (startMinutes < endMinutes) {
      if (currentMinutes >= startMinutes && currentMinutes < endMinutes) {
        return {
          start: toPgTimestamp(today, shift.start),
          end: toPgTimestamp(today, shift.end),
          label,
        };
      }
    }

    // Overnight shift, e.g. 23:00–07:00
    if (startMinutes > endMinutes) {
      if (currentMinutes >= startMinutes) {
        return {
          start: toPgTimestamp(today, shift.start),
          end: toPgTimestamp(tomorrow, shift.end),
          label,
        };
      }

      if (currentMinutes < endMinutes) {
        return {
          start: toPgTimestamp(yesterday, shift.start),
          end: toPgTimestamp(today, shift.end),
          label,
        };
      }
    }
  }

  return null;
}

async function generateScheduledShiftsForSite(siteId, targetDate) {
  const siteResult = await pool.query(
    `
    SELECT s.id, s.status AS site_status, s.shift_rules, c.status AS company_status,
           COALESCE(c.timezone, 'Europe/Athens') AS timezone,
           resumed.changed_at AS operational_resumed_at
    FROM sites s
    JOIN companies c ON c.id = s.company_id
    LEFT JOIN LATERAL (
      SELECT inactive.ended_at AS changed_at
      FROM company_inactive_intervals inactive
      WHERE inactive.company_id = c.id
        AND inactive.ended_at IS NOT NULL
      ORDER BY inactive.ended_at DESC
      LIMIT 1
    ) resumed ON TRUE
    WHERE s.id = $1
    `,
    [siteId]
  );

  if (siteResult.rows.length === 0) {
    throw new Error("Site not found");
  }

  const site = siteResult.rows[0];
  if (["archived", "inactive"].includes(site.site_status)) return [];
  if (!["active", "pilot"].includes(site.company_status)) {
    return [];
  }
  const rules =
    typeof site.shift_rules === "string"
      ? JSON.parse(site.shift_rules || "{}")
      : site.shift_rules;

  const shifts = Array.isArray(rules?.shifts) ? rules.shifts : [];

  if (shifts.length === 0) {
    return [];
  }

  const created = [];

  const [year, month, day] = targetDate.split("-").map(Number);
  const dateParts = { year, month, day };
  const nextDay = shiftDatePlusDays(year, month, day, 1);

  for (const shift of shifts) {
    if (!shift.start || !shift.end) continue;

    const startMinutes = parseTimeToMinutes(shift.start);
    const endMinutes = parseTimeToMinutes(shift.end);

    if (startMinutes === null || endMinutes === null) continue;

    const scheduledStart = toPgTimestamp(dateParts, shift.start);
    const scheduledEnd =
      startMinutes > endMinutes
        ? toPgTimestamp(nextDay, shift.end)
        : toPgTimestamp(dateParts, shift.end);

    const shiftLabel = `${shift.start}–${shift.end}`;

    const result = await pool.query(
      `
      INSERT INTO scheduled_shifts (
        site_id,
        scheduled_start,
        scheduled_end,
        shift_label,
        status,
        created_at,
        updated_at
      )
      SELECT $1, $2::timestamp, $3::timestamp, $4, 'scheduled', (NOW() AT TIME ZONE 'Europe/Athens'), (NOW() AT TIME ZONE 'Europe/Athens')
      WHERE NOT EXISTS (
        SELECT 1
        FROM scheduled_shifts
        WHERE site_id = $1
          AND scheduled_start = $2
          AND scheduled_end = $3
      )
        AND (
          $5::timestamptz IS NULL
          OR $2::timestamp >= ($5::timestamptz AT TIME ZONE $6::text)
        )
      RETURNING *
      `,
      [
        siteId,
        scheduledStart,
        scheduledEnd,
        shiftLabel,
        site.operational_resumed_at || null,
        site.timezone,
      ]
    );

    if (result.rows.length > 0) {
      created.push(result.rows[0]);
    }
  }

  return created;
}

async function generateScheduledShiftsForAllSites(targetDate) {
  const sites = await pool.query(`
    SELECT s.id
    FROM sites s
    JOIN companies c ON c.id = s.company_id
    WHERE s.status='active' AND c.status IN ('active', 'pilot')
  `);

  console.log("[SHIFT GENERATOR] Found");

  const created = [];

  for (const site of sites.rows) {
    console.log("[SHIFT GENERATOR] Processing site");

    const result = await generateScheduledShiftsForSite(site.id, targetDate);

    console.log("[SHIFT GENERATOR] Site");

    created.push(...result);
  }

  return created;
}

function startScheduledShiftGenerator() {
  const runGenerator = async () => {
    try {
      const athensToday = getAthensDateParts(new Date());
      const targetDates = [-1, 0, 1].map((offset) => {
        const dateParts = shiftDatePlusDays(
          athensToday.year,
          athensToday.month,
          athensToday.day,
          offset
        );

        return `${dateParts.year}-${pad2(dateParts.month)}-${pad2(dateParts.day)}`;
      });

      console.log("[SHIFT GENERATOR] Running for");

      const created = [];

      for (const targetDate of targetDates) {
        created.push(
          ...(await generateScheduledShiftsForAllSites(targetDate))
        );
      }

      console.log("[SHIFT GENERATOR] Created");

    } catch (err) {
  console.error("[SHIFT GENERATOR ERROR]", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      if (err.stack) {
        console.error("BACKEND_SERVER_JS_DIAG_006", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
      }
    }
  };

  setTimeout(runGenerator, 0);
  setInterval(runGenerator, 60000);
}

async function detectShiftDelayEvents() {
  const result = await pool.query(`
    INSERT INTO operational_events (
      site_id,
      scheduled_shift_id,
      guard_id,
      guard_session_id,
      event_type,
      event_status,
      severity,
      title,
      description,
      detected_at,
      created_at,
      updated_at,
      email_status
    )
    SELECT
      ss.site_id,
      ss.id,
      NULL,
      NULL,
      'SHIFT_DELAY',
      'open',
      'high',
      'Shift Delay - No Guard Login',
      'No guard login detected within 15 minutes of the scheduled shift start.',
      NOW(),
      NOW(),
      NOW(),
      'pending'
    FROM scheduled_shifts ss
    JOIN sites delay_site ON delay_site.id = ss.site_id AND delay_site.status <> 'archived'
    JOIN companies delay_company
      ON delay_company.id = delay_site.company_id
      AND delay_company.status IN ('active', 'pilot')
    LEFT JOIN LATERAL (
      SELECT inactive.ended_at AS changed_at
      FROM company_inactive_intervals inactive
      WHERE inactive.company_id = delay_company.id
        AND inactive.ended_at IS NOT NULL
      ORDER BY inactive.ended_at DESC
      LIMIT 1
    ) resumed ON TRUE
    WHERE ss.scheduled_start + INTERVAL '15 minutes'
          <= (NOW() AT TIME ZONE 'Europe/Athens')

      AND ss.scheduled_end >
          (NOW() AT TIME ZONE 'Europe/Athens')

      AND (
        resumed.changed_at IS NULL
        OR ss.scheduled_start >= (
          resumed.changed_at AT TIME ZONE COALESCE(delay_company.timezone, 'Europe/Athens')
        )
      )

      AND NOT EXISTS (
  SELECT 1
  FROM guard_sessions gs
  JOIN guards operational_guard
    ON operational_guard.id = gs.guard_id
  WHERE gs.site_id = ss.site_id
    AND operational_guard.access_mode = 'standard'
    AND gs.login_time >= ss.scheduled_start - INTERVAL '15 minutes'
    AND gs.login_time <= ss.scheduled_start + INTERVAL '15 minutes'
    AND gs.scheduled_shift_start = ss.scheduled_start
    AND gs.scheduled_shift_end = ss.scheduled_end
    AND COALESCE(gs.logout_time, ss.scheduled_start + INTERVAL '15 minutes')
        >= ss.scheduled_start + INTERVAL '15 minutes'
)

      AND NOT EXISTS (
        SELECT 1
        FROM operational_events oe
        WHERE oe.scheduled_shift_id = ss.id
          AND oe.event_type = 'SHIFT_DELAY'
          AND oe.event_status = 'open'
      )

    RETURNING
      id,
      site_id,
      scheduled_shift_id,
      event_type,
      event_status,
      detected_at
  `);

  if (result.rows.length > 0) {
    console.log("[SHIFT DELAY] Created");

    console.log("[SHIFT DELAY EVENTS]");
  }

  return result.rows;
}

function startShiftDelayMonitor() {
  const runMonitor = async () => {
    try {
      await expireGuardSessionsPastShiftGrace();
      await detectShiftDelayEvents();
      await processPendingShiftDelayEmails();
    } catch (err) {
      console.error("[SHIFT TRANSITION MONITOR ERROR]", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      if (err.stack) {
        console.error("BACKEND_SERVER_JS_DIAG_007", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
      }
    }
  };

  setTimeout(runMonitor, 0);
  setInterval(runMonitor, 60000);
}

async function recordGuardPasswordAudit(queryable, {
  companyId, siteId, guardId, actorUserId = null, eventType, metadata = {},
}) {
  await queryable.query(
    `INSERT INTO guard_password_audit_events (
       company_id, site_id, guard_id, actor_user_id, event_type, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [companyId, siteId, guardId, actorUserId, eventType, JSON.stringify(metadata)]
  );
}

async function resolveAssignableDashboardRole(queryable, requestedRole, fallbackCode = "viewer") {
  const numericRoleId = Number(requestedRole);
  const result = Number.isInteger(numericRoleId) && numericRoleId > 0
    ? await queryable.query(`SELECT * FROM dashboard_roles WHERE id = $1 AND is_active = TRUE`, [numericRoleId])
    : await queryable.query(`SELECT * FROM dashboard_roles WHERE code = $1 AND is_active = TRUE`, [requestedRole || fallbackCode]);
  return result.rows[0] || null;
}

async function recordRbacAudit(queryable, event) {
  await queryable.query(
    `INSERT INTO dashboard_rbac_audit_events
       (event_type, actor_user_id, target_user_id, role_id, company_id, before_state, after_state)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb)`,
    [event.type, event.actorUserId || null, event.targetUserId || null, event.roleId || null,
      event.companyId || null, JSON.stringify(event.before || null), JSON.stringify(event.after || null)]
  );
}

app.get("/admin/roles", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, r.code, r.name, r.description, r.scope, r.is_system_role,
              r.is_active, r.authorization_version, COUNT(DISTINCT role_user.id)::int AS user_count,
              COALESCE(array_agg(p.code ORDER BY p.code) FILTER (WHERE p.code IS NOT NULL), '{}') AS permissions
       FROM dashboard_roles r
       LEFT JOIN user_dashboard_roles ur ON ur.role_id = r.id
       LEFT JOIN users role_user ON role_user.id = ur.user_id AND role_user.company_id = $2
       LEFT JOIN dashboard_role_permissions rp ON rp.role_id = r.id
       LEFT JOIN dashboard_permissions p ON p.id = rp.permission_id
       WHERE r.is_active = TRUE OR $1::boolean = TRUE
       GROUP BY r.id ORDER BY r.is_system_role DESC, r.name ASC`,
      [req.auth.is_system_owner, req.auth.effective_company_id]
    );
    const roles = result.rows.filter((role) => req.auth.is_system_owner || role.code !== "system_owner");
    return res.json({ status: "ok", roles });
  } catch (err) {
    console.error("Fetch dashboard roles error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({ status: "error", message: "The request could not be completed." });
  }
});

app.get("/admin/roles/permissions", requireAuth, async (_req, res) => {
  const result = await pool.query(`SELECT id, code, name, description, category FROM dashboard_permissions ORDER BY category, code`);
  return res.json({ status: "ok", permissions: result.rows });
});

app.post("/admin/roles", requireAuth, dashboardRbac.requireSystemOwner, async (req, res) => {
  const client = await pool.connect();
  try {
    const name = String(req.body.name || "").trim();
    if (!name) return res.status(400).json({ status: "error", message: "Role name is required" });
    const code = dashboardRbac.createCustomRoleCode(name);
    const permissionCodes = [...new Set(Array.isArray(req.body.permissions) ? req.body.permissions : [])];
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO dashboard_roles(code,name,description,scope,is_system_role)
       VALUES($1,$2,$3,'company',FALSE) RETURNING *`,
      [code, name, String(req.body.description || "").trim()]
    );
    const role = result.rows[0];
    if (permissionCodes.length) {
      await client.query(
        `INSERT INTO dashboard_role_permissions(role_id, permission_id)
         SELECT $1, id FROM dashboard_permissions WHERE code = ANY($2::text[])`,
        [role.id, permissionCodes]
      );
    }
    await recordRbacAudit(client, { type: "ROLE_CREATED", actorUserId: req.auth.user_id, roleId: role.id, companyId: req.auth.effective_company_id, after: { ...role, permissions: permissionCodes } });
    await client.query("COMMIT");
    dashboardRbac.invalidateAll();
    return res.status(201).json({ status: "ok", role: { ...role, permissions: permissionCodes, user_count: 0 } });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Create dashboard role error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({ status: "error", message: "The request could not be completed." });
  } finally { client.release(); }
});

app.post("/admin/roles/:id/clone", requireAuth, dashboardRbac.requireSystemOwner, async (req, res) => {
  const client = await pool.connect();
  try {
    const roleId = Number(req.params.id);
    await client.query("BEGIN");
    const source = await client.query(
      `SELECT r.*, COALESCE(array_agg(p.code) FILTER (WHERE p.code IS NOT NULL), '{}') AS permissions
       FROM dashboard_roles r LEFT JOIN dashboard_role_permissions rp ON rp.role_id=r.id
       LEFT JOIN dashboard_permissions p ON p.id=rp.permission_id WHERE r.id=$1 GROUP BY r.id`, [roleId]
    );
    if (!source.rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ status: "error", message: "Role not found" }); }
    const original = source.rows[0];
    const name = String(req.body.name || `${original.name} Copy`).trim();
    const code = dashboardRbac.createCustomRoleCode(name);
    const inserted = await client.query(
      `INSERT INTO dashboard_roles(code,name,description,scope,is_system_role)
       VALUES($1,$2,$3,'company',FALSE) RETURNING *`, [code, name, original.description]
    );
    const role = inserted.rows[0];
    await client.query(
      `INSERT INTO dashboard_role_permissions(role_id,permission_id)
       SELECT $1,permission_id FROM dashboard_role_permissions WHERE role_id=$2`, [role.id, roleId]
    );
    await recordRbacAudit(client, { type: "ROLE_CREATED", actorUserId: req.auth.user_id,
      roleId: role.id, companyId: req.auth.effective_company_id, after: { ...role, cloned_from: roleId, permissions: original.permissions } });
    await client.query("COMMIT");
    return res.status(201).json({ status: "ok", role: { ...role, permissions: original.permissions, user_count: 0 } });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    return res.status(500).json({ status: "error", message: "The request could not be completed." });
  } finally { client.release(); }
});

app.put("/admin/roles/:id", requireAuth, dashboardRbac.requireSystemOwner, async (req, res) => {
  const client = await pool.connect();
  try {
    const roleId = Number(req.params.id);
    if (!Number.isInteger(roleId) || roleId <= 0) return res.status(400).json({ status: "error", message: "Invalid role id" });
    await client.query("BEGIN");
    const locked = await client.query(`SELECT * FROM dashboard_roles WHERE id=$1 FOR UPDATE`, [roleId]);
    const before = locked.rows[0];
    if (!before) { await client.query("ROLLBACK"); return res.status(404).json({ status: "error", message: "Role not found" }); }
    if (before.code === "system_owner") {
      await client.query("ROLLBACK");
      return res.status(403).json({ status: "error", message: "System Owner is protected" });
    }
    const name = String(req.body.name ?? before.name).trim();
    const description = String(req.body.description ?? before.description).trim();
    const isActive = before.is_system_role
      ? true
      : (typeof req.body.is_active === "boolean" ? req.body.is_active : before.is_active);
    const permissionCodes = [...new Set(Array.isArray(req.body.permissions) ? req.body.permissions : [])];
    const updated = await client.query(
      `UPDATE dashboard_roles SET name=$1, description=$2, is_active=$3,
         authorization_version=authorization_version+1, updated_at=NOW()
       WHERE id=$4 RETURNING *`, [name, description, isActive, roleId]
    );
    await client.query(`DELETE FROM dashboard_role_permissions WHERE role_id=$1`, [roleId]);
    if (permissionCodes.length) {
      await client.query(
        `INSERT INTO dashboard_role_permissions(role_id, permission_id)
         SELECT $1,id FROM dashboard_permissions WHERE code=ANY($2::text[])`, [roleId, permissionCodes]
      );
    }
    const affected = await client.query(`SELECT user_id FROM user_dashboard_roles WHERE role_id=$1`, [roleId]);
    await dashboardRbac.revokeAuthorizationSessions(client, affected.rows.map((row) => row.user_id));
    await recordRbacAudit(client, { type: isActive ? "ROLE_PERMISSION_CHANGED" : "ROLE_DEACTIVATED", actorUserId: req.auth.user_id, roleId, companyId: req.auth.effective_company_id, before, after: { ...updated.rows[0], permissions: permissionCodes } });
    await client.query("COMMIT");
    dashboardRbac.invalidateAll();
    return res.json({ status: "ok", role: { ...updated.rows[0], permissions: permissionCodes } });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Update dashboard role error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({ status: "error", message: "The request could not be completed." });
  } finally { client.release(); }
});

async function syncScheduledShiftsForSession(sessionId, queryable = pool) {
  await queryable.query(
    `
    INSERT INTO scheduled_shift_sessions (
      scheduled_shift_id,
      guard_session_id,
      guard_id,
      overlap_start,
      overlap_end,
      coverage_minutes,
      created_at
    )
    SELECT
      ss.id,
      gs.id,
      gs.guard_id,
      GREATEST(gs.login_time, ss.scheduled_start),
      CASE
  WHEN gs.logout_time IS NULL THEN NULL
  ELSE LEAST(gs.logout_time, ss.scheduled_end)
END,
       GREATEST(
  FLOOR(
    CASE
      WHEN gs.logout_time IS NULL THEN 0
      ELSE
        EXTRACT(EPOCH FROM (
          LEAST(gs.logout_time, ss.scheduled_end)
          - GREATEST(gs.login_time, ss.scheduled_start)
        )) / 60
    END
  ),
  0
),
      (NOW() AT TIME ZONE 'Europe/Athens')
    FROM guard_sessions gs
JOIN guards operational_guard
  ON operational_guard.id = gs.guard_id
JOIN scheduled_shifts ss
  ON ss.site_id = gs.site_id
 AND (
   (
     gs.scheduled_shift_start IS NOT NULL
     AND gs.scheduled_shift_end IS NOT NULL
     AND ss.scheduled_start = gs.scheduled_shift_start
     AND ss.scheduled_end = gs.scheduled_shift_end
   )
   OR (
     gs.scheduled_shift_start IS NULL
     AND gs.login_time >= ss.scheduled_start - INTERVAL '15 minutes'
     AND gs.login_time < ss.scheduled_end
   )
 )
WHERE gs.id = $1
  AND operational_guard.access_mode = 'standard'
    ON CONFLICT (scheduled_shift_id, guard_session_id)
    DO UPDATE SET
      overlap_start = EXCLUDED.overlap_start,
      overlap_end = EXCLUDED.overlap_end,
      coverage_minutes = EXCLUDED.coverage_minutes
    `,
    [sessionId]
  );

  await queryable.query(
    `
    UPDATE scheduled_shifts ss
    SET
      guard_id = last_session.guard_id,
      guard_session_id = last_session.guard_session_id,
      actual_login_time = first_session.overlap_start,
      actual_logout_time = CASE
  WHEN active_sessions.active_count > 0 THEN NULL
  ELSE last_session.overlap_end
END,

      coverage_minutes = COALESCE(total_coverage.coverage_minutes, 0),

      uncovered_minutes = GREATEST(
        FLOOR(EXTRACT(EPOCH FROM (ss.scheduled_end - ss.scheduled_start)) / 60)
        - COALESCE(total_coverage.coverage_minutes, 0),
        0
      ),

      coverage_percent = ROUND(
        (
          COALESCE(total_coverage.coverage_minutes, 0)
          /
          NULLIF(FLOOR(EXTRACT(EPOCH FROM (ss.scheduled_end - ss.scheduled_start)) / 60), 0)
        ) * 100,
        2
      ),

      login_delay_minutes = CASE
        WHEN first_session.overlap_start IS NULL THEN NULL
        ELSE GREATEST(
          FLOOR(EXTRACT(EPOCH FROM (first_session.overlap_start - ss.scheduled_start)) / 60),
          0
        )
      END,

      logout_delay_minutes = CASE
        WHEN last_session.overlap_end IS NULL THEN NULL
        ELSE GREATEST(
          FLOOR(EXTRACT(EPOCH FROM (last_session.overlap_end - ss.scheduled_end)) / 60),
          0
        )
      END,

      early_logout_minutes = CASE
        WHEN last_session.overlap_end IS NULL THEN NULL
        ELSE GREATEST(
          FLOOR(EXTRACT(EPOCH FROM (ss.scheduled_end - last_session.overlap_end)) / 60),
          0
        )
      END,

      coverage_status = CASE
        WHEN COALESCE(total_coverage.coverage_minutes, 0) = 0 THEN 'no_login'
        WHEN active_sessions.active_count > 0 THEN 'active'
        WHEN first_session.overlap_start <= ss.scheduled_start + INTERVAL '15 minutes'
AND last_session.overlap_end >= ss.scheduled_end - INTERVAL '15 minutes'
         AND COALESCE(total_coverage.coverage_minutes, 0) >=
             FLOOR(EXTRACT(EPOCH FROM (ss.scheduled_end - ss.scheduled_start)) / 60) - 20
          THEN 'completed'
        ELSE 'partial_coverage'
      END,

      status = CASE
        WHEN COALESCE(total_coverage.coverage_minutes, 0) = 0 THEN 'no_login'
        WHEN active_sessions.active_count > 0 THEN 'active'
        WHEN first_session.overlap_start <= ss.scheduled_start + INTERVAL '15 minutes'
AND last_session.overlap_end >= ss.scheduled_end - INTERVAL '15 minutes'
         AND COALESCE(total_coverage.coverage_minutes, 0) >=
             FLOOR(EXTRACT(EPOCH FROM (ss.scheduled_end - ss.scheduled_start)) / 60) - 20
          THEN 'completed'
        ELSE 'partial_coverage'
      END,

      updated_at = (NOW() AT TIME ZONE 'Europe/Athens')

    FROM (
      SELECT scheduled_shift_id, SUM(coverage_minutes) AS coverage_minutes
      FROM scheduled_shift_sessions
      GROUP BY scheduled_shift_id
    ) total_coverage

    LEFT JOIN LATERAL (
      SELECT overlap_start
      FROM scheduled_shift_sessions
      WHERE scheduled_shift_id = total_coverage.scheduled_shift_id
      ORDER BY overlap_start ASC
      LIMIT 1
    ) first_session ON TRUE

    LEFT JOIN LATERAL (
  SELECT
    sss.guard_id,
    sss.guard_session_id,
    CASE
      WHEN gs.logout_time IS NULL THEN NULL
      ELSE sss.overlap_end
    END AS overlap_end
  FROM scheduled_shift_sessions sss
  JOIN guard_sessions gs
    ON gs.id = sss.guard_session_id
  WHERE sss.scheduled_shift_id = total_coverage.scheduled_shift_id
  ORDER BY sss.overlap_start DESC
) last_session ON TRUE

    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS active_count
      FROM scheduled_shift_sessions sss
      JOIN guard_sessions gs ON gs.id = sss.guard_session_id
      WHERE sss.scheduled_shift_id = total_coverage.scheduled_shift_id
        AND gs.logout_time IS NULL
    ) active_sessions ON TRUE

    WHERE ss.id = total_coverage.scheduled_shift_id
    `
  );
}

async function expireGuardSessionsPastShiftGrace() {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const closedResult = await client.query(`
      WITH expired_sessions AS (
        SELECT gs.id
        FROM guard_sessions gs
        JOIN guards g
          ON g.id = gs.guard_id
        WHERE gs.logout_time IS NULL
          AND g.access_mode = 'standard'
          AND gs.scheduled_shift_end IS NOT NULL
          AND gs.scheduled_shift_end + INTERVAL '15 minutes'
              <= (NOW() AT TIME ZONE 'Europe/Athens')
        FOR UPDATE OF gs SKIP LOCKED
      )
      UPDATE guard_sessions gs
      SET
        logout_time = CASE WHEN set_config('aegis.guard_logout_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL THEN (NOW() AT TIME ZONE 'Europe/Athens') END,
        last_heartbeat = (NOW() AT TIME ZONE 'Europe/Athens'),
        status = 'shift_boundary_timeout'
      FROM expired_sessions expired
      WHERE gs.id = expired.id
        AND gs.logout_time IS NULL
      RETURNING gs.id, gs.guard_id
    `);

    if (closedResult.rows.length > 0) {
      const sessionIds = closedResult.rows.map((row) => row.id);

      await client.query(
        `
        UPDATE push_subscriptions
        SET active = FALSE, last_seen = NOW()
        WHERE session_id = ANY($1::int[])
          AND active = TRUE
        `,
        [sessionIds]
      );
    }

    await client.query("COMMIT");

    for (const row of closedResult.rows) {
      await syncScheduledShiftsForSession(row.id);
    }

    if (closedResult.rows.length > 0) {
      console.log("[SHIFT SESSION EXPIRY] Closed");
    }

    return closedResult.rows;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ----------------------------------------------------------
// GUARD LOGIN
// ----------------------------------------------------------
app.post("/guard/login", async (req, res) => {
  try {
    const { username, password, device_info } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        status: "error",
        message: "username and password are required"
      });
    }

    const existingThrottle = await authProtection.getThrottle(
      req,
      "guard",
      username
    );

    if (existingThrottle) {
      return sendAuthenticationThrottle(res, {
        retryAfterSeconds: existingThrottle.retry_after_seconds,
      });
    }

    const result = await pool.query(
      `
      SELECT g.*, s.company_id, s.status AS site_status, s.site_code, s.location AS site_location,
             c.status AS company_status
      FROM guards g
      JOIN sites s ON s.id = g.site_id
      JOIN companies c ON c.id = s.company_id
      WHERE g.username = $1
      `,
      [username]
    );

    if (result.rows.length === 0) {
      await bcrypt.compare(password, INVALID_ACCOUNT_PASSWORD_HASH);
      return rejectInvalidCredentials(
        req,
        res,
        "guard",
        username,
        null
      );
    }


    let guard = result.rows[0];
    const sessionToken = crypto.randomBytes(32).toString("hex");

    let validPassword = false;

    if (guard.password_hash && guard.password_hash.startsWith("$2")) {
      validPassword = await bcrypt.compare(password, guard.password_hash);
    } else {
      await bcrypt.compare(password, INVALID_ACCOUNT_PASSWORD_HASH);
    }

    if (!validPassword) {
      return rejectInvalidCredentials(
        req,
        res,
        "guard",
        username,
        guard.id
      );
    }

    await authProtection.recordSuccess(
      req,
      "guard",
      username,
      guard.id
    );

    if (guard.site_status === "archived") return archivedSiteResponse(res);
    if (guard.site_status === "inactive") return res.status(403).json({status:"error",code:"SITE_INACTIVE",message:"Site must be explicitly activated before guard login."});

    if (guard.active !== true) {
      return res.status(403).json({
        status: "error",
        message: "Guard account is inactive",
      });
    }

    if (!["active", "pilot"].includes(guard.company_status)) {
      return res.status(403).json({
        status: "error",
        code: "COMPANY_INACTIVE",
        message: "Company account is not active",
      });
    }

    if (guard.access_mode === "standard" && guard.must_change_password === true) {
      const temporaryPasswordExpired = guard.temporary_password_expires_at &&
        new Date(guard.temporary_password_expires_at).getTime() <= Date.now();

      if (temporaryPasswordExpired) {
        return res.status(403).json({
          status: "error",
          code: "TEMP_PASSWORD_EXPIRED",
          message: "The temporary password has expired. Ask an administrator to reset it.",
        });
      }

      const setup = createPasswordSetupToken(guard.id);
      const setupResult = await pool.query(
        `UPDATE guards g
         SET password_setup_token_hash = $1,
             password_setup_token_expires_at = NOW() + ($2 * INTERVAL '1 minute')
         FROM sites s
         WHERE g.id = $3 AND s.id = g.site_id
           AND g.active = TRUE AND g.must_change_password = TRUE
         RETURNING s.company_id, g.site_id`,
        [setup.hash, PASSWORD_SETUP_TOKEN_TTL_MINUTES, guard.id]
      );

      if (setupResult.rows.length === 0) {
        return res.status(403).json({ status: "error", message: "Password setup is unavailable." });
      }

      return res.json({
        status: "password_change_required",
        code: "GUARD_PASSWORD_CHANGE_REQUIRED",
        message: "Create a permanent password before signing in.",
        password_setup_token: setup.token,
        password_setup_token_expires_in_minutes: PASSWORD_SETUP_TOKEN_TTL_MINUTES,
        guard: { id: guard.id, username: guard.username, full_name: guard.full_name },
      });
    }

    guard = await activateTemporaryGuardAccess(guard);

if (
  guard.temporary_access_expiry_reason ||
  isTemporaryAccessExpired(guard.access_expires_at)
) {
  await pool.query(
    `
    UPDATE guard_sessions
    SET
      logout_time = CASE WHEN set_config('aegis.guard_logout_basis','database-session@'||md5(current_query()),true) IS NOT NULL THEN NOW() END,
      status = 'temporary_access_expired',
      last_heartbeat = NOW()
    WHERE guard_id = $1
      AND logout_time IS NULL
    `,
    [guard.id]
  );

  return res.status(403).json({
    status: "error",
    code: "TEMPORARY_ACCESS_EXPIRED",
    expiry_reason:
      guard.temporary_access_expiry_reason ||
      "access_period_completed",
    message: getTemporaryExpiryMessage(
      guard.temporary_access_expiry_reason
    ),
  });
}

const closedSessions = await pool.query(
  `
  UPDATE guard_sessions
  SET
    logout_time = CASE WHEN set_config('aegis.guard_logout_basis','database-session@'||md5(current_query()),true) IS NOT NULL THEN NOW() END,
    status = 'auto_closed',
    last_heartbeat = NOW()
  WHERE guard_id = $1
    AND logout_time IS NULL
  RETURNING id
  `,
  [guard.id]
);

await pool.query(
  `
  UPDATE push_subscriptions
  SET active = FALSE, last_seen = NOW()
  WHERE guard_id = $1 AND active = TRUE
  `,
  [guard.id]
);

for (const row of closedSessions.rows) {
  await syncScheduledShiftsForSession(row.id);
}

    const siteResult = await pool.query(
  `
  SELECT shift_rules
  FROM sites
  WHERE id = $1
  `,
  [guard.site_id]
);

const scheduledShift =
  siteResult.rows.length > 0
    ? getScheduledShiftFromRules(siteResult.rows[0].shift_rules)
    : null;

    console.log("SCHEDULED SHIFT:");

    const sessionResult = await pool.query(
      `
      WITH company_gate AS (
        SELECT login_company.status
        FROM sites login_site
        JOIN companies login_company ON login_company.id = login_site.company_id
        WHERE login_site.id = $2
        FOR SHARE OF login_company
      )
      INSERT INTO guard_sessions (
    guard_id,
    site_id,
    login_time,
    last_heartbeat,
    status,
    session_token,
    device_info,
    ip_address,
    created_at,
    scheduled_shift_start,
    scheduled_shift_end,
    scheduled_shift_label
  )
  SELECT
  $1,
  $2,
  CASE WHEN set_config('aegis.guard_login_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL THEN (NOW() AT TIME ZONE 'Europe/Athens') END,
  (NOW() AT TIME ZONE 'Europe/Athens'),
  'online',
  $3,
  $4,
  $5,
  (NOW() AT TIME ZONE 'Europe/Athens'),
  $6::timestamp,
  $7::timestamp,
  $8
  FROM company_gate
  WHERE company_gate.status IN ('active', 'pilot')
  RETURNING *
  `,
  [
  guard.id,
  guard.site_id,
  sessionToken,
  device_info || null,
  req.ip || null,
  scheduledShift?.start || null,
  scheduledShift?.end || null,
  scheduledShift?.label || null
]
);

if (sessionResult.rows.length === 0) {
  return res.status(403).json({
    status: "error",
    code: "COMPANY_INACTIVE",
    message: "Company account is not active",
  });
}

console.log("GUARD_SESSION_CREATED");

if (
  guard.access_mode !== ACCESS_MODE_READ_ONLY
) {
  const scheduledShiftDate =
    scheduledShift?.start?.slice(0, 10) ||
    (() => {
      const athensToday = getAthensDateParts(new Date());
      return `${athensToday.year}-${pad2(athensToday.month)}-${pad2(athensToday.day)}`;
    })();

  await generateScheduledShiftsForSite(
    guard.site_id,
    scheduledShiftDate
  );

  await syncScheduledShiftsForSession(
    sessionResult.rows[0].id
  );
}

    res.json({
      status: "ok",
      message: "Guard login successful",
      guard_session_token: sessionToken,
      guard: {
        id: guard.id,
        full_name: guard.full_name,
        username: guard.username,
        phone: guard.phone,
        role: guard.role,
site_id: guard.site_id,
site_code: guard.site_code,
site_location: guard.site_location,
access_mode: guard.access_mode,
temporary_access_started_at:
  guard.temporary_access_started_at,
access_expires_at: guard.access_expires_at
,
temporary_access_activation_deadline:
  guard.temporary_access_activation_deadline,
temporary_access_expiry_reason:
  guard.temporary_access_expiry_reason
      },
      session: sessionResult.rows[0]
    });

  } catch (err) {
    console.error("Guard login error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    res.status(500).json({
      status: "error",
      message: "The request could not be completed."
    });
  }
});

app.post("/guard/change-password", async (req, res) => {
  const client = await pool.connect();
  try {
    const { password_setup_token, new_password, confirm_password } = req.body || {};
    const parsedToken = parsePasswordSetupToken(password_setup_token);

    if (!parsedToken) {
      return res.status(400).json({ status: "error", code: "INVALID_PASSWORD_SETUP_TOKEN", message: "Invalid password setup token." });
    }
    if (new_password !== confirm_password) {
      return res.status(400).json({ status: "error", code: "PASSWORD_CONFIRMATION_MISMATCH", message: "Passwords do not match." });
    }
    const policy = validateGuardPassword(new_password);
    if (!policy.valid) {
      return res.status(400).json({ status: "error", code: "PASSWORD_POLICY_FAILED", message: policy.message, requirements: policy.errors });
    }

    await client.query("BEGIN");
    const result = await client.query(
      `SELECT g.*, s.company_id, c.status AS company_status
       FROM guards g
       INNER JOIN sites s ON s.id = g.site_id
       INNER JOIN companies c ON c.id = s.company_id
       WHERE g.id = $1
       FOR UPDATE OF g`,
      [parsedToken.guardId]
    );
    const guard = result.rows[0];
    if (!guard || !["active", "pilot"].includes(guard.company_status)) {
      await client.query("ROLLBACK");
      return res.status(403).json({
        status: "error",
        code: "COMPANY_INACTIVE",
        message: "Company account is not active",
      });
    }
    const credentialState = evaluatePasswordChangeCredential(
      guard,
      parsedToken.secret
    );

    if (credentialState.code === "TEMP_PASSWORD_EXPIRED") {
      await client.query("ROLLBACK");
      return res.status(403).json({
        status: "error",
        code: "TEMP_PASSWORD_EXPIRED",
        message: "The temporary password has expired. Ask an administrator to reset it.",
      });
    }

    if (!credentialState.valid) {
      await client.query("ROLLBACK");
      return res.status(403).json({ status: "error", code: "PASSWORD_SETUP_TOKEN_EXPIRED", message: "This password setup link is invalid or expired. Sign in again or contact an administrator." });
    }
    if (await bcrypt.compare(new_password, guard.password_hash)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ status: "error", code: "PASSWORD_REUSE_NOT_ALLOWED", message: "The permanent password must differ from the temporary password." });
    }

    const passwordHash = await bcrypt.hash(new_password, 10);
    const updated = await client.query(
      `UPDATE guards
       SET password_hash = $1, must_change_password = FALSE,
           password_changed_at = NOW(), temporary_password_created_at = NULL,
           temporary_password_expires_at = NULL, password_setup_token_hash = NULL,
           password_setup_token_expires_at = NULL
       WHERE id = $2 AND must_change_password = TRUE
         AND password_setup_token_hash = $3
         AND temporary_password_expires_at > NOW()
         AND password_setup_token_expires_at > NOW()
       RETURNING id`,
      [passwordHash, guard.id, guard.password_setup_token_hash]
    );
    if (updated.rows.length === 0) throw new Error("Password setup token was already used.");

    await recordGuardPasswordAudit(client, {
      companyId: guard.company_id, siteId: guard.site_id, guardId: guard.id,
      eventType: "GUARD_PASSWORD_CHANGED", metadata: { source_ip: req.ip || null },
    });
    await client.query("COMMIT");
    return res.json({ status: "ok", message: "Password created. Sign in with your new password." });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Guard change password error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({ status: "error", message: "Unable to change password." });
  } finally {
    client.release();
  }
});

app.post(
  "/admin/scheduled-shifts/generate",
  requireAuth,
  async (req, res) => {
    try {
      const { site_id, date } = req.body;

      const parsedSiteId = Number(site_id);
      const tenantBypass =
        false;

      if (
        !Number.isInteger(parsedSiteId) ||
        parsedSiteId <= 0
      ) {
        return res.status(400).json({
          status: "error",
          message: "Invalid site_id",
        });
      }

      if (
        typeof date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date)
      ) {
        return res.status(400).json({
          status: "error",
          message: "Invalid date format",
        });
      }

      const siteResult = await pool.query(
        `
        SELECT id
        FROM sites
        WHERE id = $1
          AND (
            $2::boolean IS FALSE
            AND company_id = $3
          )
        `,
        [
          parsedSiteId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (siteResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      const created =
        await generateScheduledShiftsForSite(
          parsedSiteId,
          date
        );

      return res.json({
        status: "ok",
        created_count: created.length,
        scheduled_shifts: created,
      });
    } catch (err) {
      console.error("Generate scheduled shifts error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

// ----------------------------------------------------------
// GUARD LOGOUT
// ----------------------------------------------------------
app.post("/guard/logout", requireGuardAuth, async (req, res) => {
  try {
    const { guard_id, session_id } = req.guard;

    const logoutResult = await pool.query(
  `
  UPDATE guard_sessions
  SET
    logout_time = CASE WHEN set_config('aegis.guard_logout_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL THEN (NOW() AT TIME ZONE 'Europe/Athens') END,
    status = 'logged_out',
    last_heartbeat = (NOW() AT TIME ZONE 'Europe/Athens')
  WHERE id = $1
    AND guard_id = $2
    AND logout_time IS NULL
  RETURNING id
  `,
  [session_id, guard_id]
);

for (const row of logoutResult.rows) {
  await pool.query(
    `
    UPDATE push_subscriptions
    SET active = FALSE, last_seen = NOW()
    WHERE guard_id = $1
      AND session_id = $2
      AND active = TRUE
    `,
    [guard_id, row.id]
  );

  await syncScheduledShiftsForSession(row.id);
}

    res.json({ status: "ok" });

  } catch (err) {
    console.error("Guard logout error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    res.status(500).json({
      status: "error",
      message: "The request could not be completed."
    });
  }
});


// ----------------------------------------------------------
// GUARD SESSION HEARTBEAT
// ----------------------------------------------------------
app.post("/guard/heartbeat", requireGuardAuth, async (req, res) => {
  try {
    const { guard_id, session_id } = req.guard;

    const result = await pool.query(
      `
      UPDATE guard_sessions
      SET
        last_heartbeat = NOW(),
        status = 'online'
      WHERE id = $1
        AND guard_id = $2
        AND logout_time IS NULL
      RETURNING *
      `,
      [session_id, guard_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "Active session not found"
      });
    }

    res.json({
      status: "ok",
      session: result.rows[0]
    });

  } catch (err) {
    console.error("Guard heartbeat error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    res.status(500).json({
      status: "error",
      message: "The request could not be completed."
    });
  }
});

// ----------------------------------------------------------
// ACTIVE GUARDS
// ----------------------------------------------------------
app.get(
  "/guards/active",
  requireAuth,
  async (req, res) => {
    try {
      const rawReviewOffset = req.query.review_offset;
      const reviewOffset = rawReviewOffset === undefined ? 0 : Number(rawReviewOffset);
      if (rawReviewOffset !== undefined && (typeof rawReviewOffset !== "string" ||
          !/^\d+$/.test(rawReviewOffset) || reviewOffset > 1000000 || reviewOffset % guardReviewPageSize !== 0)) {
        return res.status(400).json({ status: "error", code: "INVALID_REVIEW_OFFSET" });
      }

      const tenantBypass = false;

      const result = await pool.query(
        `
        SELECT
          s.id AS site_id,
          s.status AS site_status,
          s.site_code,
          s.name AS site_name,
          s.location AS site_location,

          g.id AS guard_id,
          g.full_name,
          g.username,
          g.phone,
          g.mobile_phone,

          to_char(
  gs.login_time,
  'YYYY-MM-DD"T"HH24:MI:SS.MS'
) AS login_time,

to_char(
  gs.login_time,
  'YYYY-MM-DD"T"HH24:MI:SS.MS'
) AS check_in_time,

to_char(
  gs.last_heartbeat,
  'YYYY-MM-DD"T"HH24:MI:SS.MS'
) AS last_heartbeat,

to_char(
  gs.last_heartbeat,
  'YYYY-MM-DD"T"HH24:MI:SS.MS'
) AS last_seen,
          gs.status,

          (
            gs.id IS NOT NULL
            AND gs.logout_time IS NULL
          ) AS is_currently_online,

          (
            gs.id IS NOT NULL
            AND gs.logout_time IS NULL
            AND gs.last_heartbeat > NOW() - INTERVAL '90 seconds'
          ) AS has_recent_heartbeat

        FROM sites s

LEFT JOIN guard_sessions gs
  ON gs.site_id = s.id
  AND s.status = 'active'
  AND gs.logout_time IS NULL
  AND (
    gs.scheduled_shift_end IS NULL
    OR gs.scheduled_shift_end + INTERVAL '15 minutes'
       > (NOW() AT TIME ZONE 'Europe/Athens')
  )
  AND EXISTS (
    SELECT 1
    FROM guards operational_guard
    JOIN sites assigned_site ON assigned_site.id=operational_guard.site_id AND assigned_site.company_id=s.company_id AND assigned_site.status <> 'archived'
    WHERE operational_guard.id = gs.guard_id
      AND operational_guard.access_mode = 'standard'
  )

LEFT JOIN guards g
  ON g.id = gs.guard_id

        WHERE
          $1::boolean IS FALSE
          AND s.company_id = $2
    AND s.status <> 'archived'

        ORDER BY s.id ASC
        `,
        [
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      return res.json({
        status: "ok",
        guards: result.rows,
        operational_exclusions: await operationalExclusions(pool, req.auth.effective_company_id),
        operational: await guardOperationalService.current(req.auth.effective_company_id, reviewOffset),
      });
    } catch (err) {
      console.error("Active guards error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

app.get("/dashboard/metrics", requireAuth, async (req, res) => {
  const tenantBypass = false;
  const companyId = req.auth.effective_company_id;
  const metricStatus = {};

  async function readMetric(key, sql, column) {
    try {
      const { rows } = await pool.query(sql, [tenantBypass, companyId]);
      if (key === "responseTime" && rows.length === 0) {
        metricStatus[key] = "no_data";
        return null;
      }

      const value = rows[0]?.[column];
      if (!Number.isSafeInteger(value) || value < 0) {
        metricStatus[key] = "unavailable";
        return null;
      }

      metricStatus[key] = "available";
      return value;
    } catch (error) {
      metricStatus[key] = "unavailable";
      console.error("Dashboard metrics read failed:", {
        metric: key,
        code: /^[0-9A-Z]{5}$/.test(error?.code || "") || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND"].includes(error?.code)
          ? error.code : "INTERNAL",
      });
      return null;
    }
  }

  const guardsOnDuty = await readMetric("guardsOnDuty", `
      SELECT COUNT(*)::int AS count
FROM guard_sessions gs
INNER JOIN guards g ON g.id = gs.guard_id
INNER JOIN sites s ON s.id = gs.site_id
INNER JOIN sites current_assignment ON current_assignment.id=g.site_id AND current_assignment.company_id=s.company_id AND current_assignment.status <> 'archived'
WHERE gs.logout_time IS NULL
  AND g.access_mode = 'standard'
  AND (
    gs.scheduled_shift_end IS NULL
    OR gs.scheduled_shift_end + INTERVAL '15 minutes'
       > (NOW() AT TIME ZONE 'Europe/Athens')
  )
        AND (
          $1::boolean IS FALSE
          AND s.company_id = $2
    AND s.status = 'active'
        )
        `, "count");

  const activeIncidents = await readMetric("activeIncidents", `
      SELECT COUNT(*)::int AS count
      FROM incidents i
      INNER JOIN sites s
        ON s.id = i.site_id
      WHERE i.status IN ('active', 'in_progress')
        AND (
          $1::boolean IS FALSE
          AND s.company_id = $2
    AND s.status <> 'archived'
        )
        `, "count");

  const alertsToday = await readMetric("alertsToday", `
      SELECT COUNT(*)::int AS count
      FROM incidents i
      INNER JOIN sites s
        ON s.id = i.site_id
      WHERE DATE(i.created_at) = CURRENT_DATE
        AND (
          $1::boolean IS FALSE
          AND s.company_id = $2
    AND s.status <> 'archived'
        )
        `, "count");

  const durationSeconds = await readMetric("responseTime", `
      SELECT
        i.trigger_time,
        i.resolved_time,
        EXTRACT(
          EPOCH FROM (
            i.resolved_time - i.trigger_time
          )
        )::int AS duration_seconds
      FROM incidents i
      INNER JOIN sites s
        ON s.id = i.site_id
      WHERE i.status = 'resolved'
        AND i.trigger_time IS NOT NULL
        AND i.resolved_time IS NOT NULL
        AND (
          $1::boolean IS FALSE
          AND s.company_id = $2
    AND s.status <> 'archived'
        )
      ORDER BY i.resolved_time DESC
      LIMIT 1
        `, "duration_seconds");

  let responseTime = null;
  if (durationSeconds !== null) {
    const hours = Math.floor(durationSeconds / 3600);
    const minutes = Math.floor((durationSeconds % 3600) / 60);
    const seconds = durationSeconds % 60;
    responseTime = hours > 0
      ? `${hours}h ${minutes}m ${seconds}s`
      : minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
  }

  const metrics = { activeIncidents, alertsToday, responseTime, guardsOnDuty, metricStatus, companyId };
  if (Object.values(metricStatus).every(status => status === "unavailable")) {
    return res.status(500).json({ ...metrics, status: "error", message: "Failed to load metrics" });
  }
  return res.json(metrics);
});

// ----------------------------------------------------------
// DASHBOARD INCIDENT TIMELINE
// Uses real alert_events for the latest active / recent incident
// ----------------------------------------------------------
app.get("/dashboard/incident-timeline", requireAuth, async (req, res) => {
  try {
    const tenantBypass = false;
    await ensureAlertEventsTable();

    const incidentResult = await pool.query(
  `
  SELECT
    i.id,
    i.incident_ref,
    i.status,
    i.priority,
    i.trigger_time,
    i.resolved_time,
    s.name AS site_name,
    s.location AS site_location,
    COALESCE(
      g.full_name,
      g.username,
      'Unknown guard'
    ) AS guard_name
  FROM incidents i
  INNER JOIN sites s
    ON s.id = i.site_id
  LEFT JOIN guards g
    ON g.id = i.guard_ref
  WHERE (
      i.status IN ('active', 'in_progress')
      OR (
        i.status = 'resolved'
        AND i.resolved_time > NOW() - ($3::int * INTERVAL '1 hour')
      )
    )
    AND (
      $1::boolean IS FALSE
      AND s.company_id = $2
    AND s.status <> 'archived'
    )
  ORDER BY
    CASE
      WHEN i.status IN ('active', 'in_progress') THEN 1
      WHEN i.status = 'resolved' THEN 2
      ELSE 3
    END,
    i.trigger_time DESC
  LIMIT 1
  `,
  [
    tenantBypass,
    req.auth.effective_company_id,
    INCIDENT_RESOLVED_RECENT_HOURS,
  ]
);

    if (incidentResult.rows.length === 0) {
      return res.json({
        status: "normal",
        incidentRef: null,
        location: "Normal",
        alertTime: null,
        guardName: null,
        alertStatus: "normal",
        callStatus: "normal",
        smsStatus: "normal",
        incidentStatus: "normal",
        resolvedTime: null,
        duration: null,
        events: []
      });
    }

    const incident = incidentResult.rows[0];

    const eventsResult = await pool.query(
      `
      SELECT
        id,
        event_type,
        source,
        status,
        sms_sent,
        sms_failed,
        voice_attempted,
        voice_status,
        recipient_phone,
        provider,
        provider_message_id,
        provider_call_uuid,
        event_payload,
        created_at
      FROM alert_events
      WHERE incident_id = $1
      ORDER BY created_at ASC, id ASC
      `,
      [incident.id]
    );

    const rawEvents = eventsResult.rows;

    const events = [];

rawEvents.forEach((event) => {
  if (event.event_type === "WEBAPP_ALERT") {
    events.push({
      id: `${event.id}-alert`,
      type: "alert",
      label: "Alert Triggered",
      detail: "Panic alert received from web app",
      eventType: event.event_type,
      status: event.status,
      time: event.created_at,
      provider: event.provider,
      recipientPhone: event.recipient_phone,
      providerCallUuid: event.provider_call_uuid
    });

    if (Number(event.sms_sent) > 0) {
      events.push({
        id: `${event.id}-sms-sent`,
        type: "sms",
        label: "SMS Sent",
        detail: `${event.sms_sent} SMS notification(s) sent`,
        eventType: "SMS_SENT",
        status: "completed",
        time: event.created_at,
        provider: event.provider,
        recipientPhone: event.recipient_phone,
        providerCallUuid: event.provider_call_uuid
      });
    }

    if (Number(event.sms_failed) > 0) {
      events.push({
        id: `${event.id}-sms-failed`,
        type: "sms",
        label: "SMS Failed",
        detail: `${event.sms_failed} SMS notification(s) failed`,
        eventType: "SMS_FAILED",
        status: "failed",
        time: event.created_at,
        provider: event.provider,
        recipientPhone: event.recipient_phone,
        providerCallUuid: event.provider_call_uuid
      });
    }

    return;
  }

  if (event.event_type === "VOICE_CALL_SUBMITTED") {
    events.push({
      id: event.id,
      type: "call",
      label: "Call Submitted",
      detail: event.recipient_phone
        ? `Call submitted to ${event.recipient_phone}`
        : "Voice call submitted to Vonage",
      eventType: event.event_type,
      status: event.status,
      time: event.created_at,
      provider: event.provider,
      recipientPhone: event.recipient_phone,
      providerCallUuid: event.provider_call_uuid
    });

    return;
  }

  if (event.event_type === "VOICE_WEBHOOK") {
    let label = `Call ${event.status || "Event"}`;
    let detail = event.voice_status || event.status || "Voice webhook received";

    if (event.status === "ringing") {
      label = "Call Ringing";
      detail = "Phone is ringing";
    } else if (event.status === "started") {
      label = "Call Started";
      detail = "Voice call started";
    } else if (event.status === "answered") {
      label = "Call Answered";
      detail = "Voice call answered";
    } else if (event.status === "completed") {
      label = "Call Completed";

      const duration =
        event.event_payload?.duration ||
        event.event_payload?.duration_ms ||
        null;

      detail = duration
        ? `Voice call completed · Duration: ${duration} sec`
        : "Voice call completed";
    }

    events.push({
      id: event.id,
      type: "call",
      label,
      detail,
      eventType: event.event_type,
      status: event.status,
      time: event.created_at,
      provider: event.provider,
      recipientPhone: event.recipient_phone,
      providerCallUuid: event.provider_call_uuid
    });
  }
});

events.sort((a, b) => {
  const order = {
    "Alert Triggered": 1,
    "SMS Sent": 2,
    "SMS Failed": 3,
    "Call Submitted": 4,
    "Call Started": 5,
    "Call Ringing": 6,
    "Call Answered": 7,
    "Call Completed": 8
  };

  return (
    (order[a.label] || 99) - (order[b.label] || 99) ||
    new Date(a.time) - new Date(b.time)
  );
});

    const hasCallCompleted = rawEvents.some(
      (event) =>
        event.event_type === "VOICE_WEBHOOK" &&
        event.status === "completed"
    );

    const hasCallAnswered = rawEvents.some(
      (event) =>
        event.event_type === "VOICE_WEBHOOK" &&
        event.status === "answered"
    );

    const hasCallStarted = rawEvents.some(
      (event) =>
        event.event_type === "VOICE_WEBHOOK" &&
        event.status === "started"
    );

    const hasCallRinging = rawEvents.some(
      (event) =>
        event.event_type === "VOICE_WEBHOOK" &&
        event.status === "ringing"
    );

    const hasCallSubmitted = rawEvents.some(
      (event) => event.event_type === "VOICE_CALL_SUBMITTED"
    );

    const webAlertEvent = rawEvents.find(
      (event) => event.event_type === "WEBAPP_ALERT"
    );

    const smsSent =
      webAlertEvent && Number(webAlertEvent.sms_sent) > 0;

    let callStatus = "normal";

    if (hasCallCompleted) {
      callStatus = "completed";
    } else if (hasCallAnswered) {
      callStatus = "answered";
    } else if (hasCallStarted) {
      callStatus = "started";
    } else if (hasCallRinging) {
      callStatus = "ringing";
    } else if (hasCallSubmitted) {
      callStatus = "submitted";
    }

    let duration = null;

    if (incident.trigger_time && incident.resolved_time) {
      const start = new Date(incident.trigger_time);
      const end = new Date(incident.resolved_time);
      const seconds = Math.floor((end - start) / 1000);
      const minutes = Math.floor(seconds / 60);
      const remainingSeconds = seconds % 60;

      duration = `${minutes}m ${remainingSeconds}s`;
    }

    const isResolved = incident.status === "resolved";

    return res.json({
      status: isResolved ? "resolved_recent" : "active",

      incidentId: incident.id,
      incidentRef: incident.incident_ref,
      location: incident.site_name || incident.site_location || "Unknown site",
      alertTime: incident.trigger_time,
      guardName: incident.guard_name || "Unknown guard",

      alertStatus: webAlertEvent ? "triggered" : "normal",
      callStatus,
      smsStatus: smsSent ? "completed" : "normal",
      incidentStatus: isResolved ? "resolved" : incident.status,

      resolvedTime: incident.resolved_time,
      duration,

      events
    });
  } catch (err) {
    console.error("Dashboard incident timeline error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "The request could not be completed."
    });
  }
});


// ----------------------------------------------------------
// GUARD SHIFT HISTORY
// Event Logs source of truth: scheduled_shifts
// ----------------------------------------------------------
app.get(
  "/guards/shifts/history",
  requireAuth,
  async (req, res) => {
    try {
      const tenantBypass = false;

      const result = await pool.query(
        `
      SELECT
        ss.id,
        s.company_id,

        ss.guard_id,
        COALESCE(g.full_name, g.username, 'No Login') AS full_name,

        ss.site_id,
        s.name AS site_name,
        s.location AS site_location,

        to_char(ss.scheduled_start, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS shift_start,
to_char(ss.scheduled_end, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS shift_end,

FLOOR(
  EXTRACT(EPOCH FROM (ss.scheduled_end - ss.scheduled_start)) / 60
)::int AS shift_minutes,

        ss.shift_label AS shift_label,

        ss.actual_login_time AS check_in_time,
        ss.actual_logout_time AS check_out_time,
        ss.updated_at AS last_seen,

        ss.coverage_minutes,
        ss.uncovered_minutes,
        ss.coverage_percent,
        COALESCE(
  (
    SELECT SUM(
      CASE
        WHEN gs.logout_time IS NULL THEN
          GREATEST(
            FLOOR(
              EXTRACT(EPOCH FROM (
                LEAST((NOW() AT TIME ZONE 'Europe/Athens'), ss.scheduled_end)
                - sss.overlap_start
              )) / 60
            ),
            0
          )
        ELSE COALESCE(sss.coverage_minutes, 0)
      END
    )
    FROM scheduled_shift_sessions sss
    JOIN guard_sessions gs
      ON gs.id = sss.guard_session_id
    WHERE sss.scheduled_shift_id = ss.id
  ),
  0
)::int AS live_coverage_minutes,

ROUND(
  (
    COALESCE(
      (
        SELECT SUM(
          CASE
            WHEN gs.logout_time IS NULL THEN
              GREATEST(
                FLOOR(
                  EXTRACT(EPOCH FROM (
                    LEAST((NOW() AT TIME ZONE 'Europe/Athens'), ss.scheduled_end)
                    - sss.overlap_start
                  )) / 60
                ),
                0
              )
            ELSE COALESCE(sss.coverage_minutes, 0)
          END
        )
        FROM scheduled_shift_sessions sss
        JOIN guard_sessions gs
          ON gs.id = sss.guard_session_id
        WHERE sss.scheduled_shift_id = ss.id
      ),
      0
    )
    /
    NULLIF(
      FLOOR(EXTRACT(EPOCH FROM (ss.scheduled_end - ss.scheduled_start)) / 60),
      0
    )
  ) * 100,
  2
) AS live_coverage_percent,
        ss.login_delay_minutes,
        ss.logout_delay_minutes,
        ss.early_logout_minutes,
        ss.guard_session_id,
        ss.created_at,

        EXISTS (
          SELECT 1
          FROM scheduled_shift_sessions sss
          JOIN guard_sessions gs
            ON gs.id = sss.guard_session_id
          WHERE sss.scheduled_shift_id = ss.id
            AND gs.logout_time IS NULL
        ) AS online,

        EXISTS (
          SELECT 1
          FROM scheduled_shift_sessions sss
          JOIN guard_sessions gs
            ON gs.id = sss.guard_session_id
          WHERE sss.scheduled_shift_id = ss.id
            AND gs.logout_time IS NULL
            AND gs.last_heartbeat > (NOW() AT TIME ZONE 'Europe/Athens') - INTERVAL '90 seconds'
        ) AS is_currently_online,

        CASE
          WHEN (NOW() AT TIME ZONE 'Europe/Athens') < ss.scheduled_start
            THEN 'scheduled'

          WHEN (NOW() AT TIME ZONE 'Europe/Athens') >= ss.scheduled_start
            AND (NOW() AT TIME ZONE 'Europe/Athens') < ss.scheduled_end
            AND EXISTS (
              SELECT 1
              FROM scheduled_shift_sessions sss
              JOIN guard_sessions gs
                ON gs.id = sss.guard_session_id
              WHERE sss.scheduled_shift_id = ss.id
                AND gs.logout_time IS NULL
            )
            THEN 'on_duty'

          WHEN (NOW() AT TIME ZONE 'Europe/Athens') >= ss.scheduled_start
            AND (NOW() AT TIME ZONE 'Europe/Athens') < ss.scheduled_end
            AND COALESCE(ss.coverage_minutes, 0) > 0
            THEN 'in_progress'

          WHEN (NOW() AT TIME ZONE 'Europe/Athens') >= ss.scheduled_start
            AND (NOW() AT TIME ZONE 'Europe/Athens') < ss.scheduled_end
            THEN 'no_guard'

          ELSE 'finished'
        END AS operational_status,

        CASE
          WHEN (NOW() AT TIME ZONE 'Europe/Athens') < ss.scheduled_end
            THEN 'pending'

          WHEN COALESCE(ss.coverage_minutes, 0) = 0
            THEN 'missed'

          WHEN ss.coverage_status = 'completed'
            THEN 'completed'

          ELSE 'partial_coverage'
        END AS evaluation_status,

        CASE
          WHEN (NOW() AT TIME ZONE 'Europe/Athens') < ss.scheduled_start
            THEN 'scheduled'

          WHEN (NOW() AT TIME ZONE 'Europe/Athens') < ss.scheduled_end
            AND EXISTS (
              SELECT 1
              FROM scheduled_shift_sessions sss
              JOIN guard_sessions gs
                ON gs.id = sss.guard_session_id
              WHERE sss.scheduled_shift_id = ss.id
                AND gs.logout_time IS NULL
            )
            THEN 'on_duty'

          WHEN (NOW() AT TIME ZONE 'Europe/Athens') < ss.scheduled_end
            AND COALESCE(ss.coverage_minutes, 0) > 0
            THEN 'in_progress'

          WHEN (NOW() AT TIME ZONE 'Europe/Athens') < ss.scheduled_end
            THEN 'no_guard'

          WHEN COALESCE(ss.coverage_minutes, 0) = 0
            THEN 'missed'

          WHEN ss.coverage_status = 'completed'
            THEN 'completed'

          ELSE 'partial_coverage'
        END AS display_status,

        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'guard_session_id', sss.guard_session_id,
                'guard_id', sss.guard_id,
                'guard_name', COALESCE(sg.full_name, sg.username, 'Unknown Guard'),
                'login_time', to_char(gs.login_time, 'YYYY-MM-DD"T"HH24:MI:SS.MS'),
'logout_time', CASE
  WHEN gs.logout_time IS NULL THEN NULL
  ELSE to_char(gs.logout_time, 'YYYY-MM-DD"T"HH24:MI:SS.MS')
END,
'overlap_start', to_char(sss.overlap_start, 'YYYY-MM-DD"T"HH24:MI:SS.MS'),
'overlap_end', CASE
  WHEN sss.overlap_end IS NULL THEN NULL
  ELSE to_char(sss.overlap_end, 'YYYY-MM-DD"T"HH24:MI:SS.MS')
END,
                'coverage_minutes',
CASE
  WHEN gs.logout_time IS NULL THEN
    GREATEST(
      FLOOR(
        EXTRACT(EPOCH FROM (
          LEAST((NOW() AT TIME ZONE 'Europe/Athens'), ss.scheduled_end)
          - sss.overlap_start
        )) / 60
      ),
      0
    )
  ELSE sss.coverage_minutes
END
              )
              ORDER BY sss.overlap_start ASC
            )
            FROM scheduled_shift_sessions sss
            JOIN guard_sessions gs
              ON gs.id = sss.guard_session_id
            LEFT JOIN guards sg
              ON sg.id = sss.guard_id
            WHERE sss.scheduled_shift_id = ss.id
          ),
          '[]'::json
        ) AS sessions

      FROM scheduled_shifts ss

      LEFT JOIN guards g
        ON g.id = ss.guard_id

      LEFT JOIN sites s
        ON s.id = ss.site_id

        WHERE
  (
    $1::boolean IS FALSE
    AND s.company_id = $2
  )
  AND ss.scheduled_end > to_char((NOW() AT TIME ZONE 'Europe/Athens')::date, 'YYYY-MM-DD')::timestamp
  AND ss.scheduled_start < (
    to_char((NOW() AT TIME ZONE 'Europe/Athens')::date + INTERVAL '1 day', 'YYYY-MM-DD')::timestamp
    + INTERVAL '7 hours'
  )

ORDER BY ss.scheduled_start ASC
        `,
        [
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

    res.json({
      status: "ok",
      shifts: result.rows
    });

  } catch (err) {
    console.error("Guard shift history error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    res.status(500).json({
      status: "error",
      message: "The request could not be completed."
    });
  }
});

// ----------------------------------------------------------
// ALL GUARDS
// ----------------------------------------------------------
app.get(
  "/guards",
  requireAuth,
  async (req, res) => {
    try {
      const tenantBypass = false;

      const result = await pool.query(
        `
        SELECT
          g.id,
          g.full_name,
          g.username,
          g.phone,
          g.mobile_phone,
          g.landline_phone,
          g.tax_id,
          g.home_address,
          g.education_level,
          g.foreign_languages,
          g.security_experience_range,
          g.guard_notes,
          g.assignment_status,
          g.employment_status,
          g.role,
          g.site_id,
          g.active,
          s.name AS site_name,
          s.location AS site_location
        FROM guards g
        INNER JOIN sites s
          ON s.id = g.site_id
        WHERE
  g.access_mode = 'standard'
  AND (
    $1::boolean IS FALSE
    AND s.company_id = $2
  )
        ORDER BY g.full_name ASC
        `,
        [
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      return res.json({
        status: "ok",
        guards: result.rows,
      });
    } catch (err) {
      console.error("All guards error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

// ----------------------------------------------------------
// UPDATE GUARD PROFILE
// ----------------------------------------------------------
app.put(
  "/guards/:id/profile",
  requireAuth,
  async (req, res) => {
    const client = await pool.connect();

    try {
      const { id } = req.params;

      const {
        full_name,
        username,
        mobile_phone,
        landline_phone,
        tax_id,
        home_address,
        education_level,
        foreign_languages,
        security_experience_range,
        guard_notes,
        site_id,
        assignment_status,
      } = req.body;

      const tenantBypass = false;

      await client.query("BEGIN");

      const guardResult = await client.query(
        `
        SELECT
          g.id,
          g.site_id
        FROM guards g
        INNER JOIN sites s
          ON s.id = g.site_id
        WHERE g.id = $1
          AND (
            $2::boolean IS FALSE
            AND s.company_id = $3
          )
        FOR UPDATE
        `,
        [
          id,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (guardResult.rows.length === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          status: "error",
          message: "Guard not found",
        });
      }

      if (site_id !== undefined && site_id !== null) {
        const siteResult = await client.query(
          `
          SELECT id
          FROM sites
          WHERE id = $1
            AND (
              $2::boolean IS FALSE
              AND company_id = $3
            )
          `,
          [
            site_id,
            tenantBypass,
            req.auth.effective_company_id,
          ]
        );

        if (siteResult.rows.length === 0) {
          await client.query("ROLLBACK");

          return res.status(404).json({
            status: "error",
            message: "Site not found",
          });
        }
      }

      const result = await client.query(
        `
        UPDATE guards
        SET
          full_name = $1,
          username = $2,
          mobile_phone = $3,
          landline_phone = $4,
          tax_id = $5,
          home_address = $6,
          education_level = $7,
          foreign_languages = $8,
          security_experience_range = $9,
          guard_notes = $10,
          site_id = $11,
          assignment_status = $12
        WHERE id = $13
        RETURNING *
        `,
        [
          full_name,
          username,
          mobile_phone,
          landline_phone,
          tax_id,
          home_address,
          education_level,
          foreign_languages,
          security_experience_range,
          guard_notes,
          site_id,
          assignment_status,
          id,
        ]
      );

      await client.query("COMMIT");

      return res.json({
        status: "ok",
        guard: result.rows[0],
      });
    } catch (err) {
      await client.query("ROLLBACK");

      console.error("Guard profile update error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    } finally {
      client.release();
    }
  }
);

// ----------------------------------------------------------
// ALL SITES
// ----------------------------------------------------------
app.get("/sites", requireAuth, async (req, res) => {
  try {
    const tenantBypass = false;

const result = await pool.query(
  `
  SELECT
    s.id,
    s.company_id,
    s.name,
    s.location,
    s.status,
    s.created_at,
    s.site_phone,
s.full_address,
s.coverage_type,

    CASE
      WHEN s.status <> 'active' THEN 'Guarding suspended'
      ELSE COALESCE(active_guard.full_name, 'No active guard')
    END AS active_guard,

    (
      SELECT COUNT(*)
      FROM guards g2
      WHERE g2.site_id = s.id
        AND g2.active = true
        AND g2.access_mode = 'standard'
    )::int AS guards_assigned,

    CASE
      WHEN s.status <> 'active' THEN 0
      ELSE (
        SELECT COUNT(*)
        FROM guard_sessions gs3
        WHERE gs3.site_id = s.id
          AND gs3.logout_time IS NULL
          AND (
            gs3.scheduled_shift_end IS NULL
            OR gs3.scheduled_shift_end + INTERVAL '15 minutes'
               > (NOW() AT TIME ZONE 'Europe/Athens')
          )
          AND EXISTS (
  SELECT 1
  FROM guards operational_guard
  JOIN sites current_assignment ON current_assignment.id=operational_guard.site_id AND current_assignment.company_id=s.company_id AND current_assignment.status <> 'archived'
  WHERE operational_guard.id = gs3.guard_id
    AND operational_guard.access_mode = 'standard'
)
      )::int
    END AS on_duty,

    CASE
      WHEN s.status <> 'active' THEN 'Suspended'
      ELSE 'Active'
    END AS coverage_status

    ,
CASE
  WHEN s.status <> 'active' THEN 'Inactive'
  WHEN (
    SELECT COUNT(*)
    FROM guard_sessions gs3
    WHERE gs3.site_id = s.id
      AND gs3.logout_time IS NULL
      AND (
        gs3.scheduled_shift_end IS NULL
        OR gs3.scheduled_shift_end + INTERVAL '15 minutes'
           > (NOW() AT TIME ZONE 'Europe/Athens')
      )
      AND EXISTS (
  SELECT 1
  FROM guards operational_guard
  JOIN sites current_assignment ON current_assignment.id=operational_guard.site_id AND current_assignment.company_id=s.company_id AND current_assignment.status <> 'archived'
  WHERE operational_guard.id = gs3.guard_id
    AND operational_guard.access_mode = 'standard'
)
  ) > 0 THEN 'Covered'
  ELSE 'No Guard'
END AS status_label,

CASE
  WHEN s.status <> 'active' THEN 'inactive'
  WHEN (
    SELECT COUNT(*)
    FROM guard_sessions gs3
    WHERE gs3.site_id = s.id
      AND gs3.logout_time IS NULL
      AND (
        gs3.scheduled_shift_end IS NULL
        OR gs3.scheduled_shift_end + INTERVAL '15 minutes'
           > (NOW() AT TIME ZONE 'Europe/Athens')
      )
      AND EXISTS (
  SELECT 1
  FROM guards operational_guard
  JOIN sites current_assignment ON current_assignment.id=operational_guard.site_id AND current_assignment.company_id=s.company_id AND current_assignment.status <> 'archived'
  WHERE operational_guard.id = gs3.guard_id
    AND operational_guard.access_mode = 'standard'
)
  ) > 0 THEN 'normal'
  ELSE 'no-guard'
END AS status_class

  FROM sites s
  
  LEFT JOIN LATERAL (
    SELECT
      g.full_name
    FROM guard_sessions gs
    LEFT JOIN guards g
      ON g.id = gs.guard_id
    WHERE gs.site_id = s.id
      AND gs.logout_time IS NULL
      AND (
        gs.scheduled_shift_end IS NULL
        OR gs.scheduled_shift_end + INTERVAL '15 minutes'
           > (NOW() AT TIME ZONE 'Europe/Athens')
      )
      AND g.access_mode = 'standard'
      AND EXISTS(SELECT 1 FROM sites current_assignment WHERE current_assignment.id=g.site_id AND current_assignment.company_id=s.company_id AND current_assignment.status <> 'archived')
    ORDER BY gs.login_time DESC
    LIMIT 1
  ) active_guard ON true

  WHERE (s.status <> 'archived' OR $3::boolean)
  AND (
    $1::boolean IS FALSE
    AND s.company_id = $2
  )

ORDER BY s.id ASC
  `,
  [
    tenantBypass,
    req.auth.effective_company_id,
    req.query?.include_archived === "history",
  ]
);

    res.json({
      status: "ok",
      sites: result.rows
    });

  } catch (err) {
    console.error("Sites error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    res.status(500).json({
      status: "error",
      message: "The request could not be completed."
    });
  }
});

// ----------------------------------------------------------
// ALERT RECIPIENTS TABLE
// ----------------------------------------------------------

async function ensureAlertRecipientsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS alert_recipients (
      id SERIAL PRIMARY KEY,
      company_id INTEGER,
      full_name VARCHAR(255),
      phone VARCHAR(50) NOT NULL,
      sms_enabled BOOLEAN DEFAULT true,
      voice_enabled BOOLEAN DEFAULT true,
      active BOOLEAN DEFAULT true,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
}

// ----------------------------------------------------------
// ALERT HELPERS
// ----------------------------------------------------------

async function getEffectiveAlertRecipients(companyId) {
  const resolution = await alertDispatcher.getAlertRecipientsForCompany(companyId);
  return resolution.recipients;
}

async function ensureAlertEventsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS alert_events (
      id SERIAL PRIMARY KEY,
      event_type VARCHAR(50) NOT NULL,
      mode VARCHAR(30),
      source VARCHAR(100),
      status VARCHAR(50),
      company_id INTEGER,
      recipients_count INTEGER DEFAULT 0,
      sms_sent INTEGER DEFAULT 0,
      sms_failed INTEGER DEFAULT 0,
      voice_attempted INTEGER DEFAULT 0,
      voice_status VARCHAR(50),
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
}

async function ensureIncidentGuardResponsesTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS incident_guard_responses (
      id SERIAL PRIMARY KEY,
      incident_id INTEGER REFERENCES incidents(id) ON DELETE CASCADE,
      guard_id INTEGER,
      site_id INTEGER,
      session_id INTEGER,
      question_key VARCHAR(100),
      question_text TEXT,
      answer TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
}

// ----------------------------------------------------------
// ALERT RECIPIENTS API
// ----------------------------------------------------------

app.get("/settings/alert-recipients", requireAuth, async (req, res) => {
  try {
    const recipients = await getEffectiveAlertRecipients(
      req.auth.effective_company_id
    );

    return res.json({
      status: "ok",
      recipients,
    });
  } catch (err) {
    console.error("Alert recipients GET error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "Failed to load alert recipients",
    });
  }
});


app.post("/settings/alert-recipients", requireAuth, async (req, res) => {
  try {
    await ensureAlertRecipientsTable();

    const {
      full_name,
      phone,
      sms_enabled = true,
      voice_enabled = true,
    } = req.body;

    const result = await pool.query(
      `
      INSERT INTO alert_recipients (
        company_id,
        full_name,
        phone,
        sms_enabled,
        voice_enabled
      )
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
      `,
      [
        req.auth.effective_company_id,
        full_name,
        phone,
        sms_enabled,
        voice_enabled,
      ]
    );

    return res.json({
      status: "ok",
      recipient: result.rows[0],
    });
  } catch (err) {
    console.error("Alert recipient POST error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

app.put(
  "/settings/alert-recipients/:id/toggle",
  requireAuth,
  async (req, res) => {
    try {
      const { id } = req.params;

      const result = await pool.query(
        `
        UPDATE alert_recipients
        SET active = NOT active
        WHERE id = $1
          AND company_id = $2
        RETURNING *
        `,
        [
          id,
          req.auth.effective_company_id,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Alert recipient not found",
        });
      }

      return res.json({
        status: "ok",
        recipient: result.rows[0],
      });
    } catch (err) {
      console.error("Alert recipient toggle error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

app.delete(
  "/settings/alert-recipients/:id",
  requireAuth,
  async (req, res) => {
    try {
      const { id } = req.params;

      const result = await pool.query(
        `
        DELETE FROM alert_recipients
        WHERE id = $1
          AND company_id = $2
        RETURNING id
        `,
        [
          id,
          req.auth.effective_company_id,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Alert recipient not found",
        });
      }

      return res.json({
        status: "ok",
      });
    } catch (err) {
      console.error("Alert recipient DELETE error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

// ----------------------------------------------------------
// SETTINGS - SITES MANAGEMENT
// ----------------------------------------------------------

app.get("/settings/sites", requireAuth, async (req, res) => {
  try {
    const tenantBypass = false;

    const result = await pool.query(
      `
      SELECT
  sites.id,
  sites.site_number,
  sites.site_code,
  sites.company_id,
  sites.name,
  sites.location,
  sites.status,
  to_char(
  sites.active_changed_at,
  'YYYY-MM-DD HH24:MI:SS'
) AS active_changed_at,
  sites.active_changed_by,
  u.full_name AS active_changed_by_name,
  u.role AS active_changed_by_role,
  sites.required_shifts,
  sites.full_address,
  sites.coverage_type,
  sites.shift_rules,
  sites.site_phone,
  sites.shift_schedule,
  sites.residence_contact_name,
  sites.residence_contact_phone,
  sites.supervisor_contact_name,
  sites.supervisor_contact_phone,
  sites.operational_notes,
  sites.sop_text,
  sites.sop_file_url,
  sites.sop_storage_path,
  sites.sop_title,
  sites.sop_version,
  sites.sop_updated_at,
  sites.general_notes,
  sites.access_instructions,
  sites.patrol_instructions,
  sites.emergency_instructions,
  sites.special_warnings,
  sites.created_at
      FROM sites
      LEFT JOIN users u
      ON u.id = sites.active_changed_by
      WHERE (
  $1::boolean IS FALSE
  AND sites.company_id = $2
)
      ORDER BY id ASC
      `,
      [
        tenantBypass,
        req.auth.effective_company_id,
      ]
    );

    return res.json({
      status: "ok",
      sites: result.rows,
    });
  } catch (err) {
    console.error("Settings sites GET error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

app.post("/settings/sites", requireAuth, async (req, res) => {
  try {
    const {
      name,
      location,
      required_shifts = 1,
    } = req.body;

    const siteName =
      typeof name === "string" ? name.trim() : "";

    const siteLocation =
      typeof location === "string" ? location.trim() : "";

    const requiredShifts = Number(required_shifts);

    if (!siteName) {
      return res.status(400).json({
        status: "error",
        message: "Site name is required",
      });
    }

    if (
      !Number.isInteger(requiredShifts) ||
      requiredShifts <= 0
    ) {
      return res.status(400).json({
        status: "error",
        message: "required_shifts must be a positive integer",
      });
    }

    const targetCompanyId = Number(req.auth.effective_company_id);

    if (
      !Number.isInteger(targetCompanyId) ||
      targetCompanyId <= 0
    ) {
      return res.status(403).json({
        status: "error",
        message: "Authenticated user is not assigned to a company",
      });
    }

    const site = await createSiteWithOperationalId({
      pool, companyId: targetCompanyId, name: siteName,
      location: siteLocation, requiredShifts,
      questionnaire: questionnaireRuntime.enabled ? {beforeCreate: db => questionnaireRuntime.service().prepareSiteCreation(db,targetCompanyId,req.auth.user_id)} : null,
    });

    if (!site) {
      return res.status(404).json({
        status: "error",
        message: "Company not found",
      });
    }

    return res.json({
      status: "ok",
      site,
    });
  } catch (err) {
    console.error("Settings site POST error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

app.put("/settings/sites/:id", requireAuth, async (req, res) => {
  try {
    const siteId = Number(req.params.id);

    const {
      name,
      location,
      required_shifts,
      status,
      full_address,
      site_phone,
      shift_schedule,
      residence_contact_name,
      residence_contact_phone,
      supervisor_contact_name,
      supervisor_contact_phone,
      operational_notes,
      sop_text,
      sop_file_url,
      sop_title,
      sop_version,
      coverage_type,
      shift_rules,
      general_notes,
      access_instructions,
      patrol_instructions,
      emergency_instructions,
      special_warnings,
    } = req.body;

    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({
        status: "error",
        message: "Invalid site id",
      });
    }

    const tenantBypass = false;

    const result = await pool.query(
      `
      UPDATE sites
      SET
        name = COALESCE($1, name),
        location = COALESCE($2, location),
        required_shifts = COALESCE($3, required_shifts),
        full_address = COALESCE($5, full_address),
        site_phone = COALESCE($6, site_phone),
        shift_schedule = COALESCE($7, shift_schedule),
        residence_contact_name = COALESCE($8, residence_contact_name),
        residence_contact_phone = COALESCE($9, residence_contact_phone),
        supervisor_contact_name = COALESCE($10, supervisor_contact_name),
        supervisor_contact_phone = COALESCE($11, supervisor_contact_phone),
        operational_notes = COALESCE($12, operational_notes),
        sop_text = COALESCE($13, sop_text),
        sop_file_url = sop_file_url,
        sop_title = COALESCE($15, sop_title),
        sop_version = COALESCE($16, sop_version),
        sop_updated_at = CASE
          WHEN $13 IS NOT NULL
            OR $14::text IS NOT NULL
            OR $15 IS NOT NULL
            OR $16 IS NOT NULL
          THEN NOW()
          ELSE sop_updated_at
        END,
        coverage_type = COALESCE($17, coverage_type),
        shift_rules = COALESCE($18, shift_rules),
        general_notes = COALESCE($19, general_notes),
        access_instructions = COALESCE($20, access_instructions),
        patrol_instructions = COALESCE($21, patrol_instructions),
        emergency_instructions = COALESCE($22, emergency_instructions),
        special_warnings = COALESCE($23, special_warnings)
      WHERE id = $24
  AND (
    $25::boolean IS FALSE
    AND company_id = $26
  )
  AND status IN ('active', 'inactive')
  AND ($4::text IS NULL OR status::text = $4::text)
RETURNING *
      `,
      [
        name || null,
        location || null,
        required_shifts || null,
        status || null,
        full_address || null,
        site_phone || null,
        shift_schedule || null,
        residence_contact_name || null,
        residence_contact_phone || null,
        supervisor_contact_name || null,
        supervisor_contact_phone || null,
        operational_notes || null,
        sop_text || null,
        null, // Public SOP URLs cannot be set through the site profile.
        sop_title || null,
        sop_version || null,
        coverage_type || null,
        shift_rules || null,
        general_notes || null,
        access_instructions || null,
        patrol_instructions || null,
        emergency_instructions || null,
        special_warnings || null,
        siteId,
        tenantBypass,
        req.auth.effective_company_id,
      ]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "Site not found",
      });
    }

    return res.json({
      status: "ok",
      site: result.rows[0],
    });
  } catch (err) {
    console.error("Settings site PUT error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

registerSiteSopRoutes({ app, pool, supabase, requireAuth, upload });
registerQuestionnaireRoutes({ app, requireAuth, requireGuardAuth, runtime: questionnaireRuntime });

app.post(
  "/settings/sites/:id/documents/:slot/upload",
  requireAuth,
  upload.single("site_document"),
  async (req, res) => {
    try {
      const siteId = Number(req.params.id);
      const slot = Number(req.params.slot);
      const tenantBypass = false;

      if (!Number.isInteger(siteId) || siteId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Invalid site id",
        });
      }

      if (![1, 2].includes(slot)) {
        return res.status(400).json({
          status: "error",
          message: "Invalid document slot",
        });
      }

      const siteResult = await pool.query(
        `
        SELECT
          id,
          company_id
        FROM sites
        WHERE id = $1
          AND (
            $2::boolean IS FALSE
            AND company_id = $3
          )
        `,
        [
          siteId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (siteResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      if (!req.file) {
        return res.status(400).json({
          status: "error",
          message: "No document file uploaded",
        });
      }

      if (req.file.mimetype !== "application/pdf") {
        return res.status(400).json({
          status: "error",
          message: "Only PDF files are allowed",
        });
      }

      const bucket =
        process.env.SUPABASE_SOP_BUCKET || "aegis-sop-files";

      const fileName =
        `companies/company-${siteResult.rows[0].company_id}/` +
        `sites/site-${siteId}/documents/` +
        `document-${slot}-${Date.now()}.pdf`;

      const { error: uploadError } = await supabase.storage
        .from(bucket)
        .upload(fileName, req.file.buffer, {
          contentType: "application/pdf",
          upsert: true,
        });

      if (uploadError) {
        console.error("Supabase site document upload error:");

        return res.status(500).json({
          status: "error",
          message: "Failed to upload site document",
        });
      }

      const { data } = supabase.storage
        .from(bucket)
        .getPublicUrl(fileName);

      const columnName = `document_${slot}_url`;

      const updateResult = await pool.query(
        `
        UPDATE sites
        SET ${columnName} = $1
        WHERE id = $2
          AND (
            $3::boolean IS FALSE
            AND company_id = $4
          )
        RETURNING id
        `,
        [
          data.publicUrl,
          siteId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (updateResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      return res.json({
        status: "ok",
        slot,
        document_url: data.publicUrl,
      });
    } catch (err) {
      console.error("Site document upload error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Site document upload failed",
      });
    }
  }
);

async function handleSiteLifecycle(req, res, action) {
  try {
    const siteId = Number(req.params.id);
    const companyId = Number(req.auth.effective_company_id);

    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({
        status: "error",
        message: "Invalid site id",
      });
    }

    if (!Number.isInteger(companyId) || companyId <= 0) {
      return res.status(403).json({
        status: "error",
        message: "Company context required",
      });
    }

    const result = await pool.query(
      `
      UPDATE sites
      SET
        status = CASE
          WHEN $3::text = 'archive' THEN 'archived'
          WHEN $3::text = 'restore' THEN 'inactive'
          WHEN $3::text = 'toggle'
            AND status = 'active' THEN 'inactive'
          WHEN $3::text = 'toggle'
            AND status = 'inactive' THEN 'active'
          ELSE status
        END,
        active_changed_at = NOW(),
        active_changed_by = $4
      WHERE id = $1
        AND company_id = $2
        AND (
          (
            $3::text IN ('toggle', 'archive')
            AND status IN ('active', 'inactive')
          )
          OR (
            $3::text = 'restore'
            AND status = 'archived'
          )
        )
      RETURNING *
      `,
      [
        siteId,
        companyId,
        action,
        req.auth.user_id,
      ]
    );

    if (result.rows.length === 0) {
      const existing = await pool.query(
        `SELECT id FROM sites
         WHERE id = $1 AND company_id = $2`,
        [siteId, companyId]
      );

      if (existing.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      return res.status(409).json({
        status: "error",
        message: "Site status does not allow this action",
      });
    }

    return res.json({
      status: "ok",
      site: result.rows[0],
    });

  } catch (err) {
    console.error("Site lifecycle error", {
      code: /^[0-9A-Z]{5}$/.test(err?.code || "")
        ? err.code
        : "INTERNAL",
    });

    return res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
}

app.put(
  "/settings/sites/:id/toggle-active",
  requireAuth,
  (req, res) => handleSiteLifecycle(req, res, "toggle")
);

app.put(
  "/settings/sites/:id/archive",
  requireAuth,
  (req, res) => handleSiteLifecycle(req, res, "archive")
);

app.put(
  "/settings/sites/:id/restore",
  requireAuth,
  (req, res) => handleSiteLifecycle(req, res, "restore")
);

// ----------------------------------------------------------
// SETTINGS - GUARDS MANAGEMENT
// ----------------------------------------------------------

app.get(
  "/settings/guards",
  requireAuth,
  async (req, res) => {
    try {
      const tenantBypass = false;

      const result = await pool.query(
        `
        SELECT
          g.id,
          g.full_name,
          g.username,
          g.phone,
          g.role,
          g.site_id,
          g.active,
          g.created_at,
          g.mobile_phone,
          g.landline_phone,
          g.tax_id,
          g.home_address,
          g.education_level,
          g.foreign_languages,
          g.security_experience_range,
          g.guard_notes,
          g.assignment_status,
          g.employment_status,
          g.must_change_password,
          g.temporary_password_expires_at,
          g.password_changed_at,
          CASE
            WHEN g.must_change_password = FALSE THEN 'active'
            WHEN g.temporary_password_expires_at <= NOW() THEN 'temporary_expired'
            ELSE 'temporary_pending'
          END AS password_status,
          s.name AS site_name
        FROM guards g
        INNER JOIN sites s
          ON s.id = g.site_id
        WHERE
  g.access_mode = 'standard'
  AND (
    $1::boolean IS FALSE
    AND s.company_id = $2
  )
        ORDER BY g.id ASC
        `,
        [
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      return res.json({
        status: "ok",
        guards: result.rows,
      });
    } catch (err) {
      console.error("Settings guards GET error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

app.post(
  "/settings/guards",
  requireAuth,
  async (req, res) => {
    const client = await pool.connect();
    try {
      const {
        full_name,
        username,
        phone,
        password,
        role = "guard",
        site_id,
      } = req.body;

      if (!full_name || !username || !password || !site_id) {
        return res.status(400).json({
          status: "error",
          message:
            "full_name, username, password and site_id are required",
        });
      }

      const passwordPolicy = validateGuardPassword(password);
      if (!passwordPolicy.valid) {
        return res.status(400).json({
          status: "error",
          code: "PASSWORD_POLICY_FAILED",
          message: passwordPolicy.message,
          requirements: passwordPolicy.errors,
        });
      }

      const tenantBypass = false;

      await client.query("BEGIN");

      const siteResult = await client.query(
        `
        SELECT id, company_id
        FROM sites
        WHERE id = $1
          AND (
            $2::boolean IS FALSE
            AND company_id = $3
          )
        `,
        [
          site_id,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (siteResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      const passwordHash = await bcrypt.hash(password, 10);

      const temporaryPasswordTtlHours = getTempPasswordTtlHours();
      const result = await client.query(
        `
        INSERT INTO guards (
          full_name,
          username,
          phone,
          role,
          site_id,
          active,
          password_hash,
          must_change_password,
          temporary_password_created_at,
          temporary_password_expires_at,
          password_changed_at,
          created_at
        )
        VALUES ($1,$2,$3,$4,$5,true,$6,true,NOW(),NOW() + ($7 * INTERVAL '1 hour'),NULL,NOW())
        RETURNING
          id,
          full_name,
          username,
          phone,
          role,
          site_id,
          active,
          must_change_password,
          temporary_password_expires_at,
          password_changed_at,
          created_at
        `,
        [
          full_name,
          username,
          phone || "",
          role,
          site_id,
          passwordHash,
          temporaryPasswordTtlHours,
        ]
      );

      await recordGuardPasswordAudit(client, {
        companyId: siteResult.rows[0].company_id,
        siteId: Number(site_id),
        guardId: result.rows[0].id,
        actorUserId: req.auth.user_id,
        eventType: "GUARD_TEMP_PASSWORD_ISSUED",
        metadata: { reason: "guard_created", expires_at: result.rows[0].temporary_password_expires_at },
      });
      await client.query("COMMIT");

      return res.status(201).json({
        status: "ok",
        temporary_password: password,
        temporary_password_expires_at: result.rows[0].temporary_password_expires_at,
        guard: result.rows[0],
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Settings guard POST error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      if (err.code === "23505") {
        return res.status(409).json({ status: "error", message: "Username already exists" });
      }

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    } finally {
      client.release();
    }
  }
);

app.put(
  "/settings/guards/:id",
  requireAuth,
  async (req, res) => {
    const client = await pool.connect();

    try {
      const { id } = req.params;
      const {
        full_name,
        username,
        phone,
        role,
        site_id,
        active,
      } = req.body;

      const tenantBypass = false;

      await client.query("BEGIN");

      const guardResult = await client.query(
        `
        SELECT
          g.id,
          g.site_id
        FROM guards g
        INNER JOIN sites s
          ON s.id = g.site_id
        WHERE g.id = $1
          AND (
            $2::boolean IS FALSE
            AND s.company_id = $3
          )
        FOR UPDATE
        `,
        [
          id,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (guardResult.rows.length === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          status: "error",
          message: "Guard not found",
        });
      }

      if (site_id !== undefined && site_id !== null) {
        const siteResult = await client.query(
          `
          SELECT id
          FROM sites
          WHERE id = $1
            AND (
              $2::boolean IS FALSE
              AND company_id = $3
            )
          `,
          [
            site_id,
            tenantBypass,
            req.auth.effective_company_id,
          ]
        );

        if (siteResult.rows.length === 0) {
          await client.query("ROLLBACK");

          return res.status(404).json({
            status: "error",
            message: "Site not found",
          });
        }
      }

      const result = await client.query(
        `
        UPDATE guards
        SET
          full_name = COALESCE($1, full_name),
          username = COALESCE($2, username),
          phone = COALESCE($3, phone),
          role = COALESCE($4, role),
          site_id = COALESCE($5, site_id),
          active = COALESCE($6, active)
        WHERE id = $7
        RETURNING
          id,
          full_name,
          username,
          phone,
          role,
          site_id,
          active,
          created_at
        `,
        [
          full_name || null,
          username || null,
          phone || null,
          role || null,
          site_id ?? null,
          typeof active === "boolean" ? active : null,
          id,
        ]
      );

      await client.query("COMMIT");

      return res.json({
        status: "ok",
        guard: result.rows[0],
      });
    } catch (err) {
      await client.query("ROLLBACK");

      console.error("Settings guard PUT error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    } finally {
      client.release();
    }
  }
);

app.put(
  "/settings/guards/:id/toggle-active",
  requireAuth,
  async (req, res) => {
    try {
      const { id } = req.params;
      const tenantBypass = false;

      const result = await pool.query(
        `
        UPDATE guards g
        SET active = NOT g.active
        FROM sites s
        WHERE g.id = $1
          AND s.id = g.site_id
          AND (
            $2::boolean IS FALSE
            AND s.company_id = $3
          )
        RETURNING
          g.id,
          g.full_name,
          g.username,
          g.phone,
          g.role,
          g.site_id,
          g.active,
          g.created_at
        `,
        [
          id,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Guard not found",
        });
      }

      return res.json({
        status: "ok",
        guard: result.rows[0],
      });
    } catch (err) {
      console.error("Settings guard toggle error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

async function resetGuardPassword(req, res) {
  const client = await pool.connect();
  const closedSessionIds = [];
  try {
    const guardId = Number(req.params.id);
    if (!Number.isInteger(guardId) || guardId <= 0) {
      return res.status(400).json({ status: "error", message: "Invalid guard id" });
    }

    const tenantBypass = false;
    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);
    const temporaryPasswordTtlHours = getTempPasswordTtlHours();

    await client.query("BEGIN");
    const result = await client.query(
      `UPDATE guards g
       SET password_hash = $1, must_change_password = TRUE,
           temporary_password_created_at = NOW(),
           temporary_password_expires_at = NOW() + ($2 * INTERVAL '1 hour'),
           password_changed_at = NULL, password_setup_token_hash = NULL,
           password_setup_token_expires_at = NULL
       FROM sites s
       WHERE g.id = $3 AND s.id = g.site_id
         AND g.access_mode = 'standard'
         AND ($4::boolean IS FALSE AND s.company_id = $5)
       RETURNING g.id, g.full_name, g.username, g.site_id,
                 g.temporary_password_expires_at, s.company_id`,
      [passwordHash, temporaryPasswordTtlHours, guardId, tenantBypass, req.auth.effective_company_id]
    );

    if (result.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ status: "error", message: "Guard not found" });
    }

    const closed = await client.query(
      `UPDATE guard_sessions
       SET logout_time = CASE WHEN set_config('aegis.guard_logout_basis','Europe/Athens@'||md5(current_query()),true) IS NOT NULL THEN (NOW() AT TIME ZONE 'Europe/Athens') END,
           status = 'password_reset',
           last_heartbeat = (NOW() AT TIME ZONE 'Europe/Athens')
       WHERE guard_id = $1 AND logout_time IS NULL
       RETURNING id`,
      [guardId]
    );
    closedSessionIds.push(...closed.rows.map((row) => row.id));

    await client.query(
      `UPDATE push_subscriptions
       SET active = FALSE, last_seen = NOW()
       WHERE guard_id = $1 AND active = TRUE`,
      [guardId]
    );

    const guard = result.rows[0];
    await recordGuardPasswordAudit(client, {
      companyId: guard.company_id, siteId: guard.site_id, guardId,
      actorUserId: req.auth.user_id, eventType: "GUARD_PASSWORD_RESET",
      metadata: { revoked_session_count: closedSessionIds.length, expires_at: guard.temporary_password_expires_at },
    });

    await commitGuardPasswordReset({
      client,
      closedSessionIds,
      syncScheduledShiftsForSession,
    });

    return res.json({
      status: "ok",
      message: "Temporary guard password issued. Active sessions were revoked.",
      temporary_password: temporaryPassword,
      temporary_password_expires_at: guard.temporary_password_expires_at,
      guard: {
        id: guard.id, full_name: guard.full_name, username: guard.username,
        site_id: guard.site_id,
        password_status: "temporary_pending",
        must_change_password: true,
        temporary_password_expires_at: guard.temporary_password_expires_at,
        password_changed_at: null,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Settings guard reset password error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({ status: "error", message: "Unable to reset guard password." });
  } finally {
    client.release();
  }
}

app.post("/settings/guards/:id/reset-password", requireAuth, resetGuardPassword);
app.put("/settings/guards/:id/reset-password", requireAuth, resetGuardPassword);

// ----------------------------------------------------------
// ALERT CONFIGURATION STATUS
// ----------------------------------------------------------
app.post(
  "/admin/scheduled-shifts/generate",
  requireAuth,
  async (req, res) => {
    try {
      const { site_id, date } = req.body;

      const parsedSiteId = Number(site_id);
      const tenantBypass =
        false;

      if (
        !Number.isInteger(parsedSiteId) ||
        parsedSiteId <= 0
      ) {
        return res.status(400).json({
          status: "error",
          message: "Invalid site_id",
        });
      }

      if (
        typeof date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date)
      ) {
        return res.status(400).json({
          status: "error",
          message: "Invalid date format",
        });
      }

      const siteResult = await pool.query(
        `
        SELECT id
        FROM sites
        WHERE id = $1
          AND (
            $2::boolean IS FALSE
            AND company_id = $3
          )
        `,
        [
          parsedSiteId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (siteResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      const created =
        await generateScheduledShiftsForSite(
          parsedSiteId,
          date
        );

      return res.json({
        status: "ok",
        created_count: created.length,
        scheduled_shifts: created,
      });
    } catch (err) {
      console.error("Generate scheduled shifts error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

app.get(
  "/event-logs",
  requireAuth,
  async (req, res) => {
    try {
      await ensureAlertEventsTable();

      const tenantBypass =
        false;

      const result = await pool.query(
        `
        SELECT ae.*
        FROM alert_events ae
        LEFT JOIN sites s ON s.id = ae.site_id
        WHERE
          $1::boolean IS FALSE
          AND COALESCE(ae.company_id, s.company_id) = $2
        ORDER BY ae.created_at DESC
        LIMIT 50
        `,
        [
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      return res.json({
        status: "ok",
        logs: result.rows,
      });
    } catch (err) {
      console.error("Event logs error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "The request could not be completed.",
      });
    }
  }
);

// ----------------------------------------------------------
// ANALYTICS SUMMARY
// ----------------------------------------------------------
app.get(
  "/analytics/summary",
  requireAuth,
  async (req, res) => {
  try {
    const companyId = req.auth.effective_company_id;
const tenantBypass =
  false;

    const siteResult = await pool.query(
      `
      SELECT
  COUNT(*)::int AS total_sites,
  COALESCE(SUM(required_shifts), 0)::int AS required_shifts
FROM sites
WHERE
  ($1::boolean IS FALSE AND company_id = $2)
  AND status = 'active'
      `,
      [
    tenantBypass,
    companyId,
  ]
    );

    
    const companySummary = siteResult.rows[0];

    const alertsResult = await pool.query(
  `
  SELECT COUNT(*)::int AS alerts_count
  FROM alert_events ae
  INNER JOIN sites s
    ON s.id = ae.site_id
  WHERE
    ($1::boolean IS FALSE AND s.company_id = $2)
  `,
  [
    tenantBypass,
    companyId,
  ]
);

    const guardsResult = await pool.query(
  `
  SELECT COUNT(*)::int AS assigned_guards
  FROM guards g
  INNER JOIN sites s
    ON s.id = g.site_id
  WHERE
  g.active = true
  AND g.access_mode = 'standard'
  AND s.status = 'active'
  AND ($1::boolean IS FALSE AND s.company_id = $2)
  `,
  [
    tenantBypass,
    companyId,
  ]
);

    const alertsCount = alertsResult.rows[0].alerts_count;
    const assignedGuards = guardsResult.rows[0].assigned_guards;
    const requiredShifts =
  companySummary.required_shifts;

    let riskLevel = "No Data";

    if (alertsCount > 0 && alertsCount <= 5) {
      riskLevel = "Normal";
    } else if (alertsCount >= 6 && alertsCount <= 10) {
      riskLevel = "Medium";
    } else if (alertsCount >= 11) {
      riskLevel = "High";
    }

    let readinessRatio = null;
    let readinessLevel = "No Data";

    if (requiredShifts > 0) {
      readinessRatio = Number(
        (assignedGuards / requiredShifts).toFixed(2)
      );

      if (readinessRatio >= 1.3) {
        readinessLevel = "High";
      } else if (readinessRatio >= 1) {
        readinessLevel = "Medium";
      } else {
        readinessLevel = "Low";
      }
    }

    res.json({
      status: "ok",
      updated_at: new Date().toISOString(),

      company: {
  total_sites:
    companySummary.total_sites,
},

      alerts: {
        count: alertsCount,
        risk_level: riskLevel
      },

      readiness: {
        assigned_guards: assignedGuards,
        required_shifts: requiredShifts,
        ratio: readinessRatio,
        level: readinessLevel
      },

      fatigue: {
        level: "No Data",
        reason: "Guard shift history is not connected yet"
      },

      stability: {
        score: "No Data",
        reason: "Stability requires fatigue data"
      }
    });

  } catch (err) {
    console.error("Analytics summary error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "The request could not be completed."
    });
  }
});

// ----------------------------------------------------------
// DASHBOARD TEST ALERT
// ----------------------------------------------------------
const ALERT_SUCCESS_STATUSES = new Set(["delivered", "completed"]);
const ALERT_FAILURE_STATUSES = new Set([
  "failed", "rejected", "busy", "unanswered", "cancelled",
  "timeout", "expired", "undeliverable",
]);

function summarizeFinalNotifications(notifications = []) {
  const attempted = notifications.length;
  const successful = notifications.filter((item) =>
    ALERT_SUCCESS_STATUSES.has(String(item.status || "").toLowerCase())
  ).length;
  const failed = notifications.filter((item) =>
    ALERT_FAILURE_STATUSES.has(String(item.status || "").toLowerCase())
  ).length;
  const pending = Math.max(0, attempted - successful - failed);

  let status = "not_attempted";
  if (attempted > 0 && pending > 0) status = failed > 0 ? "partial_failure" : "pending";
  else if (attempted > 0 && failed === attempted) status = "failed";
  else if (failed > 0) status = "partial_failure";
  else if (attempted > 0) status = "completed";

  return { attempted, successful, pending, failed, status };
}

async function hydrateTestAlertRows(rows = []) {
  const prepared = rows
    .map((row) => ({
      row,
      result: row?.event_payload?.result
        ? JSON.parse(JSON.stringify(row.event_payload.result))
        : null,
    }))
    .filter((item) => item.result);

  const messageIds = [...new Set(prepared.flatMap(({ result }) =>
    (result.notifications?.sms || [])
      .map((item) => item.provider_message_id)
      .filter(Boolean)
  ))];
  const callUuids = [...new Set(prepared.flatMap(({ result }) =>
    (result.notifications?.voice || [])
      .map((item) => item.provider_call_uuid)
      .filter(Boolean)
  ))];

  const [smsReceipts, voiceReceipts] = await Promise.all([
    messageIds.length
      ? pool.query(
          `
          SELECT DISTINCT ON (provider_message_id)
            provider_message_id, status, created_at, event_payload
          FROM alert_events
          WHERE event_type = 'SMS_DELIVERY_RECEIPT'
            AND provider_message_id = ANY($1::varchar[])
          ORDER BY provider_message_id, created_at DESC, id DESC
          `,
          [messageIds]
        )
      : Promise.resolve({ rows: [] }),
    callUuids.length
      ? pool.query(
          `
          SELECT DISTINCT ON (provider_call_uuid)
            provider_call_uuid, status, created_at, event_payload
          FROM alert_events
          WHERE event_type = 'VOICE_WEBHOOK'
            AND provider_call_uuid = ANY($1::varchar[])
          ORDER BY provider_call_uuid, created_at DESC, id DESC
          `,
          [callUuids]
        )
      : Promise.resolve({ rows: [] }),
  ]);

  const smsById = new Map(
    smsReceipts.rows.map((row) => [row.provider_message_id, row])
  );
  const voiceByUuid = new Map(
    voiceReceipts.rows.map((row) => [row.provider_call_uuid, row])
  );

  return prepared.map(({ row, result }) => {
    const smsNotifications = result.notifications?.sms || [];
    const voiceNotifications = result.notifications?.voice || [];

    for (const notification of smsNotifications) {
      const receipt = smsById.get(notification.provider_message_id);
      if (!receipt) continue;
      notification.status = receipt.status;
      notification.final_status_at = receipt.created_at;
      notification.error_message = ALERT_FAILURE_STATUSES.has(
        String(receipt.status || "").toLowerCase()
      ) ? receipt.event_payload?.error || null : null;
    }

    for (const notification of voiceNotifications) {
      const receipt = voiceByUuid.get(notification.provider_call_uuid);
      if (!receipt) continue;
      notification.status = receipt.status;
      notification.final_status_at = receipt.created_at;
      notification.error_message = ALERT_FAILURE_STATUSES.has(
        String(receipt.status || "").toLowerCase()
      ) ? receipt.event_payload?.error || null : null;
    }

    result.sms = { ...result.sms, ...summarizeFinalNotifications(smsNotifications) };
    result.voice = { ...result.voice, ...summarizeFinalNotifications(voiceNotifications) };
    result.status = summarizeFinalNotifications([
      ...smsNotifications,
      ...voiceNotifications,
    ]).status;
    result.tested_at = result.tested_at || row.created_at;
    result.test_id = row.id;
    return result;
  });
}

async function getLatestTestAlertResult(companyId) {
  const lastTestResult = await pool.query(
    `
    SELECT id, created_at, event_payload
    FROM alert_events
    WHERE company_id = $1
      AND event_type = 'test_alert'
    ORDER BY created_at DESC, id DESC
    LIMIT 1
    `,
    [companyId]
  );
  const [result = null] = await hydrateTestAlertRows(lastTestResult.rows);
  return result;
}

const testAlertResultReader = createTestAlertResultReader({
  pool,
  hydrateTestAlertRows,
});

app.post("/alerts/test", requireAuth, async (req, res) => {
  try {
    const text =
      `AEGIS LINK TEST ALERT\n` +
      `Source: Dashboard Settings\n` +
      `This is a system notification test.\n` +
      `Time: ${new Date().toISOString()}`;

    const result = await alertDispatcher.dispatchAlertNotifications({
      mode: "test",
      source: "Dashboard Settings",
      companyId: req.auth.effective_company_id,
      message: text,
    });

    return res.json({
      status: "ok",
      email: {status: "queued", source_event_id: result.test_id},
      message: "Test alert dispatch completed",
      result,
    });
  } catch (err) {
    console.error("Test alert dispatch error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({
      status: "error",
      message: "Test alert could not be dispatched",
    });
  }
});

app.get("/settings/test-alerts/:testId", requireAuth, async (req, res) => {
  try {
    const rawTestId = String(req.params.testId || "");
    const testId = /^\d+$/.test(rawTestId) ? Number(rawTestId) : NaN;
    if (!Number.isSafeInteger(testId) || testId <= 0) {
      return res.status(404).json({ status: "error", message: "Test alert not found" });
    }

    const result = await testAlertResultReader.getById(
      req.auth.effective_company_id,
      testId
    );
    if (!result) {
      return res.status(404).json({ status: "error", message: "Test alert not found" });
    }

    return res.json({ status: "ok", result });
  } catch (err) {
    console.error("Test alert result error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({
      status: "error",
      message: "Failed to load test alert result",
    });
  }
});

app.get("/settings/test-alert-history", requireAuth, async (req, res) => {
  try {
    const requestedPage = Number.parseInt(req.query.page, 10);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const page = Number.isFinite(requestedPage) && requestedPage > 0
      ? requestedPage
      : 1;
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 50)
      : 10;
    const offset = (page - 1) * limit;

    const [historyResult, countResult] = await Promise.all([
      pool.query(
        `
        SELECT id, created_at, event_payload
        FROM alert_events
        WHERE company_id = $1
          AND event_type = 'test_alert'
        ORDER BY created_at DESC, id DESC
        LIMIT $2 OFFSET $3
        `,
        [req.auth.effective_company_id, limit, offset]
      ),
      pool.query(
        `
        SELECT COUNT(*)::int AS total
        FROM alert_events
        WHERE company_id = $1
          AND event_type = 'test_alert'
        `,
        [req.auth.effective_company_id]
      ),
    ]);

    const items = await hydrateTestAlertRows(historyResult.rows);
    const total = countResult.rows[0]?.total || 0;

    return res.json({
      status: "ok",
      items,
      pagination: {
        page,
        limit,
        total,
        total_pages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    console.error("Test alert history error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({
      status: "error",
      message: "Failed to load test alert history",
    });
  }
});

app.get("/settings/alert-configuration", requireAuth, async (req, res) => {
  try {
    const resolution = await alertDispatcher.getAlertRecipientsForCompany(
      req.auth.effective_company_id
    );
    const recipients = resolution.recipients;
    const savedResult = await getLatestTestAlertResult(req.auth.effective_company_id);

    return res.json({
      status: "ok",
      recipient_source: resolution.source,
      fallback_used: resolution.fallback_used,
      sms: {
        recipients_count: recipients.length,
        enabled_count: recipients.filter((item) => item.sms_enabled).length,
      },
      voice: {
        recipients_count: recipients.length,
        enabled_count: recipients.filter((item) => item.voice_enabled).length,
      },
      escalation: { order: "SMS and Voice in parallel" },
      last_test: savedResult,
    });
  } catch (err) {
    console.error("Alert configuration error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({
      status: "error",
      message: "Failed to load alert configuration",
    });
  }
});

// ----------------------------------------------------------
// DASHBOARD SETTINGS CONFIG
// ----------------------------------------------------------
app.use("/settings", createOperationalConfigRouter({
  requireAuth, requireAnyPermission: dashboardRbac.requireAnyPermission,
  notificationHistory: createNotificationHistory(),
}));
// Preserve legacy response keys, require the existing dashboard.view authorization.
app.get("/settings/config", requireAuth, (req, res) => {
  res.set("Cache-Control", "private, no-store, max-age=0");
  res.set("Vary", "Authorization");
  return res.json(legacyConfig(process.env));
});

// ----------------------------------------------------------
// SYSTEM STATUS
// ----------------------------------------------------------
// Retired: the legacy endpoint returned platform-wide operational counts.
app.get("/system/status/legacy-internal", requireAuth, (_req, res) =>
  res.status(410).json({ status: "error", code: "ENDPOINT_RETIRED" }));

app.use(
  "/admin/patrol-corrections",
  createPatrolCorrectionsRouter({ pool, requireAuth, requirePermission: dashboardRbac.requirePermission })
);

app.use(createRandomPatrolRouter({
  pool,
  requireAuth,
  requirePermission: dashboardRbac.requirePermission,
  requireAllPermissions: dashboardRbac.requireAllPermissions,
}));

app.get("/patrols/sites/:siteId/scans/:scanId/location",
  requireAuth,
  dashboardRbac.requirePermission("patrols.view"),
  patrolScanLocation.handle
);

const shiftReportVideo = createShiftReportVideoRuntime({
  requireAuth, requireGuardAuth,
  keysFactory: () => questionnaireRuntime.service().keys,
});
app.use(shiftReportVideo.router);

app.use(
  createShiftReportsRouter({
    pool,
    requireAuth,
    requireGuardAuth,
    storage: createSupabaseGuardReportsStorage(),
    puppeteer,
    videoService: shiftReportVideo.service,
  })
);

// Public endpoint intentionally exposes platform health only.
app.get("/system/status", async (_req, res) => {
  try {
    return res.json(await systemStatusService.getPublicStatus());
  } catch (err) {
    console.error("Public system status error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(503).json({
      overall_status: "offline",
      scope: "platform",
      checked_at: new Date().toISOString(),
      message: "The request could not be completed.",
    });
  }
});

app.get("/system/status/tenant", requireAuth, async (req, res) => {
  try {
    return res.json(
      await systemStatusService.getTenantStatus(req.auth.effective_company_id)
    );
  } catch (err) {
    console.error("Tenant system status error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({
      overall_status: "offline",
      scope: "tenant",
      checked_at: new Date().toISOString(),
      message: "The request could not be completed.",
    });
  }
});

app.get("/system/status/global", requireAuth, async (req, res) => {
  if (!req.auth.is_system_owner) {
    return res.status(403).json({
      status: "error",
      message: "System owner access required",
    });
  }

  try {
    return res.json(await systemStatusService.getGlobalStatus());
  } catch (err) {
    console.error("Global system status error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({
      overall_status: "offline",
      scope: "global",
      checked_at: new Date().toISOString(),
      message: "The request could not be completed.",
    });
  }
});

app.use(
  "/admin/companies",
  requireAuth,
  dashboardRbac.requireSystemOwner,
  createCompaniesRouter({
    pool,
    hashPassword: bcrypt.hash,
    generateTemporaryPassword,
    syncScheduledShiftsForSession,
  })
);

// ----------------------------------------------------------
// Helper: Αποστολή SMS μέσω Vonage (κοινή λογική)
// ----------------------------------------------------------
async function sendVonageSms(to, text) {
  return alertDispatcher.provider.sendSms(to, text);
}


// ----------------------------------------------------------
// Vonage SMS Test Route (χρησιμοποιεί το helper sendVonageSms)
// ----------------------------------------------------------
app.post('/test-sms', requireAuth, async (req, res) => {
  if (!isSystemOwner(req.auth)) {
    return res.status(403).json({
      status: "error",
      message: "Forbidden",
    });
  }

  const { to, text } = req.body;

  if (!to || !text) {
    return res.status(400).json({ error: 'Required fields: to, text' });
  }

  try {
    const data = await sendVonageSms(to, text);
    res.json({ status: 'ok', data });
  } catch (err) {
    console.error("Vonage SMS Error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    res.status(500).json({ error: 'SMS failed', details: "The request could not be completed." });
  }
});

// === ALERT ENDPOINT used by the WebApp ===
app.post('/alert', requireGuardAuth, async (req, res) => {
  // No request-body logging: alert metadata may identify an operational incident.

  const {
  triggeredAt,
  source,
  latitude,
  longitude,
  accuracy,
  battery,
  locationAddress
} = req.body || {};

const {
  guard_id: guardId,
  session_id: sessionId,
  site_id: siteId,
  company_id: companyId,
} = req.guard;

  const alertTime = new Date();


  const incidentRef = `INC-${Date.now()}`;

  const text =
    `NOCTUA PANIC ALERT\n` +
    `Site: ${siteId || 'N/A'}\n` +
    `Guard: ${guardId || 'N/A'}\n` +
    `Source: ${source || 'noctua-panic-webapp'}\n` +
    `Time: ${alertTime}`;

  try {
    const incidentResult = await pool.query(
  `
  INSERT INTO incidents (
    incident_ref,
    company_id,
    site_id,
    guard_ref,
    status,
    priority,
    trigger_time,
    resolved_time,
    auto_reset_time,
    ai_summary,
    needs_support,
    incident_latitude,
    incident_longitude,
    incident_accuracy,
    incident_battery_level,
    incident_address,
    incident_location_timestamp,
    created_at${questionnaireRuntime.captureColumns}
  )
  SELECT
    $1,
    s.company_id,
    $2::int,
    $3::int,
    'active',
    '${INCIDENT_RULES.defaultPanicPriority}',
    $4::timestamptz,
    NULL,
    $4::timestamptz + INTERVAL '${INCIDENT_RULES.activeToInProgressMinutes} minutes',
    $5,
    true,
    $6,
    $7,
    $8,
    $9,
    $10,
    $11::timestamptz,
    NOW()${questionnaireRuntime.captureValues}
  FROM sites s
  WHERE s.id = $2::int
  RETURNING *
  `,
  [
    incidentRef,
    siteId,
    guardId,
    alertTime,
    'Panic alert triggered from web app.',
    latitude || null,
    longitude || null,
    accuracy !== null && accuracy !== undefined ? Math.round(Number(accuracy)) : null,
    battery !== null && battery !== undefined ? Math.round(Number(battery)) : null,
    latitude && longitude
  ? await reverseGeocode(latitude, longitude)
  : locationAddress || null,
    triggeredAt || alertTime,
    ...(questionnaireRuntime.enabled ? [sessionId] : [])
  ]
);

    const incident = incidentResult.rows[0];
    if (!incident) {
      throw new Error("Authenticated site was not found for incident creation");
    }

    questionnaireRuntime.enqueue(incident.id);
    emailNotifications.kick();
    const dispatchResult = await isolateIncidentNotifications(() => alertDispatcher.dispatchAlertNotifications({
      mode: "incident",
      source: source || "webapp",
      companyId,
      message: text,
      incident_id: incident.id,
      site_id: siteId,
      guard_id: guardId,
    }));

    return res.json({
      status: 'ok',
      message: 'Alert received, incident created, notification attempts processed',
      incident: incidentResult.rows[0],
      dispatch: dispatchResult,
      email: {status: 'queued', source_event_id: incident.id},
      recipients: [
        ...new Set([
          ...dispatchResult.notifications.sms.map((item) => item.phone),
          ...dispatchResult.notifications.voice.map((item) => item.phone),
        ]),
      ],
      notifications: dispatchResult.notifications,
    });

  } catch (err) {
    console.error("ALERT_PROCESSING_FAILED");

    return res.status(500).json({
      status: 'error',
      message: 'Alert received but processing failed',
      code: 'ALERT_PROCESSING_FAILED'
    });
  }
});


// ----------------------------------------------------------
// Vonage delivery webhooks
// ----------------------------------------------------------

async function smsDeliveryHook(req, res) {
  try {
    const payload = { ...(req.query || {}), ...(req.body || {}) };
    const messageId = payload.messageId || payload["message-id"] || null;
    const deliveryStatus = String(payload.status || "unknown").toLowerCase();

    if (!messageId) return res.status(200).send("ok");

    const submittedLookup = await pool.query(
      `
      SELECT company_id, mode, incident_id, site_id, guard_id, recipient_phone
      FROM alert_events
      WHERE provider_message_id = $1
        AND event_type = 'SMS_NOTIFICATION_RESULT'
      ORDER BY id DESC
      LIMIT 1
      `,
      [messageId]
    );
    const submitted = submittedLookup.rows[0] || {};

    await ensureAlertEventsTable();
    await pool.query(
      `
      INSERT INTO alert_events (
        event_type, mode, company_id, source, status,
        incident_id, site_id, guard_id, recipient_phone,
        provider, provider_message_id, event_payload
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
      `,
      [
        "SMS_DELIVERY_RECEIPT",
        submitted.mode || null,
        submitted.company_id || null,
        "vonage",
        deliveryStatus,
        submitted.incident_id || null,
        submitted.site_id || null,
        submitted.guard_id || null,
        submitted.recipient_phone || payload.msisdn || payload.to || null,
        "vonage",
        messageId,
        JSON.stringify({
          status: deliveryStatus,
          error: payload["err-code"] && payload["err-code"] !== "0"
            ? `Vonage delivery error ${payload["err-code"]}`
            : null,
          timestamp: payload["message-timestamp"] || payload.timestamp || null,
          network_code: payload["network-code"] || null,
        }),
      ]
    );

    return res.status(200).send("ok");
  } catch (err) {
    console.error("Vonage SMS delivery webhook error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(200).send("ok");
  }
}

app.get("/webhooks/sms-delivery", smsDeliveryHook);
app.post("/webhooks/sms-delivery", smsDeliveryHook);

// Vonage Voice Webhooks (match Vonage Application URLs)

function answerNcco(req, res) {
  console.log("VONAGE ANSWER HIT:");

  const audioUrl = process.env.ALERT_AUDIO_URL;

  if (!audioUrl) {
    return res.status(500).json([{ action: "talk", text: "Audio URL is not configured." }]);
  }

  return res.json([{ action: "stream", streamUrl: [audioUrl] }]);
}

app.get('/webhooks/answer', answerNcco);
app.post('/webhooks/answer', answerNcco);

async function eventHook(req, res) {
  try {
    const payload = req.body || {};
    const callStatus = payload.status || "unknown";
    const callUuid = payload.uuid || payload.conversation_uuid || null;

    const incidentLookup = await pool.query(
      `
      SELECT
        company_id,
        mode,
        incident_id,
        site_id,
        guard_id,
        recipient_phone
      FROM alert_events
      WHERE provider_call_uuid = $1
        AND event_type = 'VOICE_CALL_SUBMITTED'
      ORDER BY id DESC
      LIMIT 1
      `,
      [callUuid]
    );

    const incidentInfo = incidentLookup.rows[0] || {};

    console.log("VONAGE VOICE EVENT:");

    await ensureAlertEventsTable();

    await pool.query(
      `
      INSERT INTO alert_events (
        event_type, mode, company_id,
        source,
        status,
        incident_id,
        site_id,
        guard_id,
        recipient_phone,
        voice_attempted,
        voice_status,
        provider,
        provider_call_uuid,
        event_payload
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      `,
      [
        "VOICE_WEBHOOK",
        incidentInfo.mode || null,
        incidentInfo.company_id || null,
        "vonage",
        callStatus,

        incidentInfo.incident_id || null,
        incidentInfo.site_id || null,
        incidentInfo.guard_id || null,
        incidentInfo.recipient_phone || null,

        1,
        callStatus,
        "vonage",
        callUuid,
        JSON.stringify({
          status: callStatus,
          error: payload.reason || payload.detail || null,
          direction: payload.direction || null,
          timestamp: payload.timestamp || null,
          duration: payload.duration || null,
          rate: payload.rate || null,
        })
      ]
    );

    return res.status(200).send("ok");
  } catch (err) {
    console.error("Vonage voice webhook error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(200).send("ok");
  }
}

app.get('/webhooks/event', eventHook);
app.post('/webhooks/event', eventHook);

app.get("/incidents/live", requireAuth, async (req, res) => {

  try {
    const tenantBypass = false;

    const result = await pool.query(
  `
  SELECT
    i.id,
    i.incident_ref,
    i.status,
    i.priority,
    i.trigger_time,
    i.resolved_time,
    i.ai_summary,
    i.needs_support,
    i.incident_latitude,
    i.incident_longitude,
    i.incident_accuracy,
    i.incident_battery_level,
    i.incident_address,
    i.incident_location_timestamp,

    s.name AS site_name,

    COALESCE(
      g.full_name,
      g.username
    ) AS guard_name

  FROM incidents i

  INNER JOIN sites s
    ON s.id = i.site_id

  LEFT JOIN guards g
    ON g.id = i.guard_ref AND EXISTS (
      SELECT 1 FROM sites assignment WHERE assignment.id = g.site_id AND assignment.company_id = s.company_id
    )

  WHERE (
    $1::boolean IS FALSE
    AND s.company_id = $2
    AND s.status <> 'archived'
  )

  ORDER BY i.trigger_time DESC
  `,
  [
    tenantBypass,
    req.auth.effective_company_id,
  ]
);

    res.json(result.rows);

  } catch (err) {
    console.error("BACKEND_SERVER_JS_DIAG_008", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      error: "live incidents failed"
    });
  }

});

app.get("/incidents/site-monitoring", requireAuth, async (req, res) => {
  try {
    const workspaceQuery = req.query.workspace === undefined ? null : parseIncidentPage(req.query);
    if (workspaceQuery) effectiveCompany(req.auth.effective_company_id);
    const tenantBypass = false;
    await pool.query(
  `
  UPDATE incidents i
  SET
    status = 'in_progress'
  FROM sites s
  WHERE s.id = i.site_id
    AND i.status = 'active'
    AND (i.company_id = s.company_id OR i.company_id IS NULL)
    AND i.auto_reset_time IS NOT NULL
    AND i.auto_reset_time <= NOW()
    AND (
      $1::boolean IS FALSE
      AND s.company_id = $2
    AND s.status <> 'archived'
    )
  `,
  [
    tenantBypass,
    req.auth.effective_company_id,
  ]
);

    if (workspaceQuery) {
      const companyId = req.auth.effective_company_id;
      const workspace = await readOpenWorkspace(pool, companyId, workspaceQuery);
      const focus = workspaceQuery.focus ? await readIncidentDetail(pool, companyId, workspaceQuery.focus) : null;
      res.set("Cache-Control", "private, no-store, max-age=0");
      return res.json({ status: "ok", open_incident_counts: workspace.counts,
        workspace: { ...workspace, focus } });
    }

    const result = await pool.query(
  `
      SELECT
        s.id AS site_id,
        s.name AS site_name,
        s.location AS site_location,
        s.status AS site_status,

        COALESCE(gs.full_name, gs.username, 'No active guard') AS guard_name,

        i.id AS incident_id,
        i.incident_ref,
        i.status AS incident_status,
        i.priority,
        i.trigger_time,
        i.resolved_time,
        i.ai_summary,
        i.needs_support,
        i.incident_latitude,
i.incident_longitude,
i.incident_accuracy,
i.incident_battery_level,
i.incident_address,
i.incident_location_timestamp,
        ae.status AS alert_event_status,
        ae.sms_sent,
        ae.sms_failed,
        ae.voice_attempted,
        ae.voice_status,
        ae.has_call_submitted,
ae.has_call_ringing,
ae.has_call_answered,
ae.has_call_completed,

        CASE
  WHEN s.status <> 'active' THEN 'inactive'
  WHEN i.id IS NULL THEN 'normal'
  ELSE i.status
END AS display_status

      FROM sites s

      LEFT JOIN LATERAL (
  SELECT
    gs.site_id,
    g.full_name,
    g.username,
    gs.login_time
  FROM guard_sessions gs
  LEFT JOIN guards g
    ON g.id = gs.guard_id
  WHERE gs.site_id = s.id
    AND gs.logout_time IS NULL
    AND g.access_mode = 'standard'
    AND EXISTS(SELECT 1 FROM sites current_assignment WHERE current_assignment.id=g.site_id AND current_assignment.company_id=s.company_id AND current_assignment.status <> 'archived')
  ORDER BY gs.login_time DESC
  LIMIT 1
) gs ON true

      LEFT JOIN LATERAL (
  SELECT *
  FROM incidents i
  WHERE i.site_id = s.id
    AND (i.company_id = s.company_id OR i.company_id IS NULL)
    AND (
      (
        i.status = 'active'
        AND (
          i.auto_reset_time IS NULL
          OR i.auto_reset_time > NOW()
        )
      )
      OR i.status = 'in_progress'
    )
  ORDER BY i.trigger_time DESC
  LIMIT 1
) i ON true
       LEFT JOIN LATERAL (
  SELECT
    ae.*,

    EXISTS (
      SELECT 1
      FROM alert_events e
      WHERE e.incident_id = i.id
        AND e.event_type = 'VOICE_CALL_SUBMITTED'
    ) AS has_call_submitted,

    EXISTS (
      SELECT 1
      FROM alert_events e
      WHERE e.incident_id = i.id
        AND e.event_type = 'VOICE_WEBHOOK'
        AND e.status = 'ringing'
    ) AS has_call_ringing,

    EXISTS (
      SELECT 1
      FROM alert_events e
      WHERE e.incident_id = i.id
        AND e.event_type = 'VOICE_WEBHOOK'
        AND e.status = 'answered'
    ) AS has_call_answered,

    EXISTS (
      SELECT 1
      FROM alert_events e
      WHERE e.incident_id = i.id
        AND e.event_type = 'VOICE_WEBHOOK'
        AND e.status = 'completed'
    ) AS has_call_completed

  FROM alert_events ae
  WHERE ae.event_type = 'WEBAPP_ALERT'
    AND ae.incident_id = i.id
  ORDER BY ae.created_at DESC
  LIMIT 1
) ae ON true
WHERE (
  $1::boolean IS FALSE
  AND s.company_id = $2
    AND s.status <> 'archived'
)
      ORDER BY s.id ASC
      `,
  [
    tenantBypass,
    req.auth.effective_company_id,
  ]
);

    const cards = result.rows.map((row) => ({
      siteId: row.site_id,
      title: row.site_name,
      site: row.site_name,
      location: row.site_location,

      guard:
  row.display_status === "inactive"
    ? "Guarding suspended"
    : row.guard_name || "Waiting for guard check-in",

      status: row.display_status || "normal",
      priority: row.priority || "Normal",

      incidentId: row.incident_ref || null,
      incidentDbId: row.incident_id || null,
      triggerTime: row.trigger_time || null,
      resolvedTime: row.resolved_time || null,
      incidentLatitude: row.incident_latitude || null,
incidentLongitude: row.incident_longitude || null,
incidentAccuracy: row.incident_accuracy || null,
incidentBatteryLevel: row.incident_battery_level || null,
incidentAddress: row.incident_address || null,
incidentLocationTimestamp: row.incident_location_timestamp || null,
      
      triggerStatus: row.incident_id
  ? row.display_status === "resolved"
    ? "Completed"
    : "Received"
  : "Ready",

smsStatus: row.incident_id
  ? Number(row.sms_sent) > 0
    ? "Sent"
    : Number(row.sms_failed) > 0
    ? "Failed"
    : "Sending"
  : "Ready",

callStatus: row.incident_id
  ? row.has_call_completed
    ? "Completed"
    : row.has_call_answered
    ? "Answered"
    : row.has_call_ringing
    ? "Ringing"
    : row.has_call_submitted
    ? "Dialing"
    : "Pending"
  : "Ready",

aiStatus: row.incident_id
  ? row.alert_event_status === "completed"
    ? "Completed"
    : "Processing"
  : "Ready",

      aiSummary: row.ai_summary || null,
      escalation: row.needs_support ? "Supervisor required" : "Standby",
    }));

    // Count all open incidents, not the latest incident selected for each site card.
    // Aggregate failure must not break existing card consumers or imply zero incidents.
    let openIncidentCounts = null;
    try {
      openIncidentCounts = await readOpenIncidentCounts(pool, req.auth.effective_company_id);
    } catch {
      console.error("SITE_MONITORING_COUNTS_UNAVAILABLE");
    }
    const focusedId = req.query.focused_incident_id;
    let focusedIncident;
    const mayFocusIncident = req.auth.is_system_owner === true || req.auth.permissions?.includes("guards.view");
    if (mayFocusIncident && typeof focusedId === "string" && /^[1-9]\d*$/.test(focusedId) && Number.isSafeInteger(Number(focusedId))) {
      res.set("Cache-Control", "no-store");
      try {
        focusedIncident = {
          id: focusedId,
          incident: await readWorkspaceIncident(pool, req.auth.effective_company_id, focusedId, true),
        };
      } catch {
        console.error("FOCUSED_INCIDENT_UNAVAILABLE");
      }
    }
    res.json({
      status: "ok",
      cards,
      open_incident_counts: openIncidentCounts,
      ...(focusedIncident ? { focused_incident: focusedIncident } : {}),
    });
  } catch (err) {
    if (err?.status === 400 || err?.status === 403) {
      return res.status(err.status).json({status: "error", code: err.code});
    }
    console.error("Site monitoring error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

app.get(
  "/incidents/:id/guard-responses",
  requireAuth,
  async (req, res) => {
    try {
      await ensureIncidentGuardResponsesTable();

      const incidentId = Number(req.params.id);
      const tenantBypass =
        false;

      if (
        !Number.isInteger(incidentId) ||
        incidentId <= 0
      ) {
        return res.status(400).json({
          status: "error",
          message: "Invalid incident id",
        });
      }

      const incidentResult = await pool.query(
        `
        SELECT
          i.id
        FROM incidents i
        INNER JOIN sites s
          ON s.id = i.site_id
        WHERE i.id = $1
          AND (i.company_id = s.company_id OR i.company_id IS NULL)
          AND (
            $2::boolean IS FALSE
            AND s.company_id = $3
          )
        `,
        [
          incidentId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (incidentResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Incident not found",
        });
      }

      if (questionnaireRuntime.enabled) {
        const canonical = await questionnaireRuntime.service().report({auth:req.auth,companyId:Number(req.auth.effective_company_id),actorId:Number(req.auth.user_id)},incidentId,'report');
        if (canonical) return res.json({status:"ok",responses:canonical.responses,questionnaire:canonical,guard_notes:""});
      }
      const result = await pool.query(
        `
        SELECT
          igr.id,
          igr.incident_id,
          igr.guard_id,
          igr.site_id,
          igr.session_id,
          igr.question_key,
          igr.question_text,
          igr.answer,
          igr.created_at
        FROM incident_guard_responses igr
        WHERE igr.incident_id = $1
        ORDER BY igr.created_at ASC
        `,
        [incidentId]
      );

      return res.json({
        status: "ok",
        responses: result.rows,
        guard_notes: result.rows
          .map(
            (row) =>
              `${row.question_text}\n${row.answer}`
          )
          .join("\n\n"),
      });
    } catch (err) {
      console.error("GUARD_RESPONSES_READ_FAILED");

      return res.status(500).json({
        status: "error",
        message: "Guard responses unavailable",
      });
    }
  }
);

app.post(
  "/incidents/:id/resolve",
  requireAuth,
  async (req, res) => {
    const incidentId = Number(req.params.id);
    if (!Number.isSafeInteger(incidentId) || incidentId <= 0) {
      return res.status(400).json({ status: "error", message: "Invalid incident id" });
    }

    const approvedBy = req.auth.username;
    if (!approvedBy) {
      return res.status(403).json({ status: "error", code: "PERMISSION_DENIED" });
    }

    const fields = [
      "supervisor_notified", "supervisor_name", "supervisor_notes",
      "guard_contacted", "guard_contacted_name", "guard_notes",
      "residence_contacted", "residence_contacted_name", "residence_notes",
      "admin_notes",
    ];
    const values = fields.map(field => req.body?.[field] ?? null);
    if (values.some((value, index) => value !== null &&
        typeof value !== (fields[index].endsWith("_notified") || fields[index].endsWith("_contacted") ? "boolean" : "string"))) {
      return res.status(400).json({ status: "error", code: "INVALID_INCIDENT_RESOLUTION" });
    }

    let client;
    try {
      client = await pool.connect();
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      // Serializes resolution attempts for the incident and keeps its tenant assignment stable.
      const { rows: [incident] } = await client.query(
        `SELECT i.status, s.status AS site_status
         FROM incidents i
         JOIN sites s ON s.id = i.site_id
         WHERE i.id = $1 AND s.company_id = $2
           AND (i.company_id = s.company_id OR i.company_id IS NULL)
         FOR UPDATE OF i FOR SHARE OF s`,
        [incidentId, req.auth.effective_company_id]
      );

      if (!incident || incident.site_status === "archived") {
        await client.query("ROLLBACK");
        if (incident) return archivedSiteResponse(res);
        return res.status(404).json({ status: "error", message: "Incident not found" });
      }

      if (incident.status === "resolved") {
        // A lost response can be retried using the same authenticated operator and details.
        const { rows: [last] } = await client.query(
          `SELECT supervisor_notified, supervisor_name, supervisor_notes,
                  guard_contacted, guard_contacted_name, guard_notes,
                  residence_contacted, residence_contacted_name, residence_notes,
                  admin_notes, approved_by
           FROM incident_resolution_actions
           WHERE incident_id = $1
           ORDER BY approved_at DESC NULLS LAST, id DESC
           LIMIT 1`,
          [incidentId]
        );
        await client.query("COMMIT");
        if (last?.approved_by === approvedBy && fields.every((field, index) => last[field] === values[index])) {
          return res.json({ status: "ok", message: "Incident resolved", incident_id: incidentId, already_applied: true });
        }
        return res.status(409).json({
          status: "error", code: "INCIDENT_ALREADY_RESOLVED", incident_id: incidentId,
          message: "This incident has already been resolved.",
        });
      }

      if (!["active", "in_progress"].includes(incident.status)) {
        await client.query("ROLLBACK");
        return res.status(409).json({ status: "error", code: "INCIDENT_NOT_OPEN", message: "This incident is not open." });
      }

      await client.query(
        `INSERT INTO incident_resolution_actions (
           incident_id, supervisor_notified, supervisor_name, supervisor_notes,
           guard_contacted, guard_contacted_name, guard_notes,
           residence_contacted, residence_contacted_name, residence_notes,
           admin_notes, approved_by, approved_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())`,
        [incidentId, ...values, approvedBy]
      );
      const update = await client.query(
        "UPDATE incidents SET status = 'resolved', resolved_time = NOW() WHERE id = $1",
        [incidentId]
      );
      if (update.rowCount !== 1) throw new Error("INCIDENT_RESOLUTION_UPDATE_FAILED");

      await client.query("COMMIT");
      return res.json({ status: "ok", message: "Incident resolved", incident_id: incidentId });
    } catch (error) {
      if (client) await client.query("ROLLBACK").catch(() => {});
      console.error("INCIDENT_RESOLUTION_FAILED", {
        code: /^[0-9A-Z]{5}$/.test(error?.code || "") ? error.code : "INTERNAL",
      });
      return res.status(500).json({ status: "error", code: "INCIDENT_RESOLUTION_FAILED", message: "Incident resolution could not be confirmed." });
    } finally {
      client?.release();
    }
  }
);

app.get("/incidents/history", requireAuth, async (req, res) => {
  try {
    const query = parseIncidentPage(req.query, true);
    const companyId = effectiveCompany(req.auth.effective_company_id);
    const history = await readIncidentHistory(pool, companyId, query);
    const focus = query.focus ? await readIncidentDetail(pool, companyId, query.focus) : null;
    res.set("Cache-Control", "private, no-store, max-age=0");
    return res.json({ status: "ok", history: { ...history, focus: focus?.status === "resolved" ? focus : null } });
  } catch (error) {
    if (error?.status === 400 || error?.status === 403) {
      return res.status(error.status).json({status: "error", code: error.code});
    }
    console.error("INCIDENT_HISTORY_READ_FAILED");
    return res.status(500).json({status: "error", code: "INCIDENT_HISTORY_UNAVAILABLE"});
  }
});

app.get("/incidents/resolved", requireAuth, async (req, res) => {
  try {
    const tenantBypass = false;
    const companyTimezone = await getCompanyTimezone(
  req.auth.effective_company_id
);
    const { date, site_id } = req.query;

    const values = [
  tenantBypass,
  req.auth.effective_company_id,
];
    let query = `
      SELECT
  i.id,
  i.incident_ref,
  i.status,
  i.priority,

  i.trigger_time,
  i.resolved_time,

  i.ai_summary,
  i.needs_support,
  i.incident_latitude,
  i.incident_longitude,
  i.incident_accuracy,
  i.incident_battery_level,
  i.incident_address,

  i.incident_location_timestamp,

  s.id AS site_id,
  s.name AS site_name,
  s.location AS site_location,

  COALESCE(g.full_name, g.username, 'Unknown guard') AS guard_name,

  ira.supervisor_notified,
  ira.supervisor_name,
  ira.supervisor_notes,
  ira.guard_contacted,
  ira.guard_contacted_name,
  ira.guard_notes,
  ira.residence_contacted,
  ira.residence_contacted_name,
  ira.residence_notes,
  ira.admin_notes,
  ira.approved_by,
  ira.approved_at

      FROM incidents i

      LEFT JOIN sites s
        ON s.id = i.site_id

      LEFT JOIN guards g
        ON g.id = i.guard_ref AND EXISTS (
          SELECT 1 FROM sites assignment WHERE assignment.id = g.site_id AND assignment.company_id = s.company_id
        )

      LEFT JOIN LATERAL (
        SELECT *
        FROM incident_resolution_actions ira
        WHERE ira.incident_id = i.id
        ORDER BY ira.approved_at DESC
        LIMIT 1
      ) ira ON true

      WHERE i.status = 'resolved'
      AND (i.company_id = s.company_id OR i.company_id IS NULL)
      AND (
  $1::boolean IS FALSE
  AND s.company_id = $2
)
    `;

    if (date) {
      values.push(date);
      query += `
        AND DATE(i.resolved_time) = $${values.length}::date
      `;
    }

    if (site_id) {
      values.push(site_id);
      query += `
        AND i.site_id = $${values.length}
      `;
    }

    query += `
      ORDER BY i.resolved_time DESC
      LIMIT 10
    `;

    const result = await pool.query(query, values);

    const incidents = result.rows.map((incident) => ({
  ...incident,

  trigger_time_display: formatReportTime(
    incident.trigger_time,
    companyTimezone
  ),

  resolved_time_display: formatReportTime(
    incident.resolved_time,
    companyTimezone
  ),

  incident_location_timestamp_display: formatReportTime(
    incident.incident_location_timestamp,
    companyTimezone
  ),

  approved_at_display: formatReportTime(
    incident.approved_at,
    companyTimezone
  ),
}));


    res.json({
  status: "ok",
  incidents,
});

  } catch (err) {
    console.error("RESOLVED_INCIDENTS_READ_FAILED");

    res.status(500).json({
      status: "error",
      message: "Failed to load resolved incidents",
    });
  }
});


function formatDuration(ms) {
  if (!ms || ms < 0) return "N/A";

  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }

  return `${minutes}m ${seconds}s`;
}

function formatReportTime(value, timezone = "Europe/Athens") {
  if (!value) return null;

  // Αν είναι ήδη formatted local timestamp (χωρίς timezone),
  // μην κάνεις νέα timezone μετατροπή.
  if (typeof value === "string" && !value.endsWith("Z")) {
    const [datePart, timePart] = value.split("T");
    if (datePart && timePart) {
      const [y, m, d] = datePart.split("-");
      return `${d}/${m}/${y}, ${timePart}`;
    }
  }

  return new Date(value).toLocaleString("el-GR", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

app.get(
  "/incidents/:id/report",
  requireAuth,
  async (req, res) => {
  try {
  const incidentId = Number(req.params.id);

const companyTimezone = await getCompanyTimezone(
  req.auth.effective_company_id
);

const tenantBypass = false;

if (
  !Number.isInteger(incidentId) ||
  incidentId <= 0
) {
  return res.status(400).json({
    status: "error",
    message: "Invalid incident id",
  });
}
    const incidentResult = await pool.query(
      `
      SELECT
        i.id,
        i.incident_ref,
        i.status,
        i.priority,
        i.trigger_time,
        i.resolved_time,
        i.ai_summary,
        i.needs_support,
        i.needs_support,
i.incident_latitude,
i.incident_longitude,
i.incident_accuracy,
i.incident_battery_level,
i.incident_address,
i.incident_location_timestamp,
        s.id AS site_id,
        s.name AS site_name,
        s.location AS site_location,
        COALESCE(g.full_name, g.username, 'Unknown guard') AS guard_name
      FROM incidents i
      LEFT JOIN sites s ON s.id = i.site_id
      LEFT JOIN guards g ON g.id = i.guard_ref AND EXISTS (
        SELECT 1 FROM sites assignment WHERE assignment.id = g.site_id AND assignment.company_id = s.company_id
      )
      WHERE i.id = $1
        AND (i.company_id = s.company_id OR i.company_id IS NULL)
  AND (
    $2::boolean IS FALSE
    AND s.company_id = $3
  )
      `,
      [
  incidentId,
  tenantBypass,
  req.auth.effective_company_id,
]
    );

    if (incidentResult.rows.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "Incident not found",
      });
    }

    const incident = incidentResult.rows[0];

    const canonicalQuestionnaire = questionnaireRuntime.enabled ? await questionnaireRuntime.service().report({auth:req.auth,companyId:Number(req.auth.effective_company_id),actorId:Number(req.auth.user_id)},incidentId,'export') : null;
    const guardResponsesResult = canonicalQuestionnaire ? {rows:canonicalQuestionnaire.responses} : await pool.query(
      `
      SELECT
        question_key,
        question_text,
        answer,
        created_at
      FROM incident_guard_responses
      WHERE incident_id = $1
      ORDER BY created_at ASC
      `,
      [incidentId]
    );

    const resolutionResult = await pool.query(
      `
      SELECT
        supervisor_name,
        supervisor_notes,
        guard_contacted_name,
        guard_notes,
        residence_contacted_name,
        residence_notes,
        admin_notes,
        approved_by,
        approved_at
      FROM incident_resolution_actions
      WHERE incident_id = $1
      ORDER BY approved_at DESC
      LIMIT 1
      `,
      [incidentId]
    );

    const alertEventsResult = await pool.query(
  `
  SELECT
    id,
    event_type,
    source,
    status,
    sms_sent,
    sms_failed,
    voice_attempted,
    voice_status,
    recipient_phone,
    provider,
    provider_call_uuid,
    event_payload,
    created_at
  FROM alert_events
  WHERE incident_id = $1
    AND (company_id = $2 OR (company_id IS NULL AND (site_id IS NULL OR site_id = $3)))
  ORDER BY created_at ASC, id ASC
  `,
  [incidentId, req.auth.effective_company_id, incident.site_id]
);

    const guardResponses = guardResponsesResult.rows;
    const resolution = resolutionResult.rows[0] || null;
    const alertEvents = alertEventsResult.rows;

    const durationMs =
      incident.trigger_time && incident.resolved_time
        ? new Date(incident.resolved_time) - new Date(incident.trigger_time)
        : null;

    const timeline = [];

alertEvents.forEach((event) => {
  if (event.event_type === "WEBAPP_ALERT") {
    timeline.push({
      event: "Alert Triggered",
      timestamp: event.created_at,
      display_time: formatReportTime(
  event.created_at,
  companyTimezone
),
    });

    if (Number(event.sms_sent) > 0) {
      timeline.push({
        event: `SMS Sent (${event.sms_sent})`,
        timestamp: event.created_at,
        display_time: formatReportTime(
  event.created_at,
  companyTimezone
),
      });
    }

    if (Number(event.sms_failed) > 0) {
      timeline.push({
        event: `SMS Failed (${event.sms_failed})`,
        timestamp: event.created_at,
        display_time: formatReportTime(
  event.created_at,
  companyTimezone
),
      });
    }

    return;
  }

  if (event.event_type === "VOICE_CALL_SUBMITTED") {
    timeline.push({
      event: event.recipient_phone
        ? `Voice Call Submitted (${event.recipient_phone})`
        : "Voice Call Submitted",
      timestamp: event.created_at,
      display_time: formatReportTime(
  event.created_at,
  companyTimezone
),
    });

    return;
  }

  if (event.event_type === "VOICE_WEBHOOK") {
    let label = `Voice Call ${event.status || "Event"}`;

    if (event.status === "started") {
      label = "Voice Call Started";
    }

    if (event.status === "ringing") {
      label = "Voice Call Ringing";
    }

    if (event.status === "answered") {
      label = "Voice Call Answered";
    }

    if (event.status === "completed") {
      const duration =
        event.event_payload?.duration ||
        event.event_payload?.duration_ms ||
        null;

      label = duration
        ? `Voice Call Completed (${duration} sec)`
        : "Voice Call Completed";
    }

    timeline.push({
      event: label,
      timestamp: event.created_at,
      display_time: formatReportTime(
  event.created_at,
  companyTimezone
),
    });
  }
});

if (guardResponses.length > 0 && guardResponses[0].submitted !== false) {
  const lastResponse = guardResponses[guardResponses.length - 1];

  timeline.push({
    event: "Guard Questions Completed",
    timestamp: lastResponse.created_at,
    display_time: formatReportTime(
  lastResponse.created_at,
  companyTimezone
),
  });
}

if (resolution?.approved_at) {
  timeline.push({
    event: "Investigation Completed",
    timestamp: resolution.approved_at,
    display_time: formatReportTime(
  resolution.approved_at,
  companyTimezone
),
  });
}

if (incident.resolved_time) {
  timeline.push({
    event: "Incident Resolved",
    timestamp: incident.resolved_time,
    display_time: formatReportTime(
  incident.resolved_time,
  companyTimezone
),
  });
}

    timeline.sort((a, b) => {
  const order = {
    "Alert Triggered": 1,
    "SMS Sent": 2,
    "SMS Failed": 3,
    "Voice Call Submitted": 4,
    "Voice Call Started": 5,
    "Voice Call Ringing": 6,
    "Voice Call Answered": 7,
    "Voice Call Completed": 8,
    "Guard Questions Completed": 9,
    "Investigation Completed": 10,
    "Incident Resolved": 11
  };

  const getOrder = (item) => {
    if (item.event?.startsWith("SMS Sent")) return order["SMS Sent"];
    if (item.event?.startsWith("SMS Failed")) return order["SMS Failed"];
    if (item.event?.startsWith("Voice Call Submitted")) return order["Voice Call Submitted"];
    if (item.event?.startsWith("Voice Call Completed")) return order["Voice Call Completed"];
    return order[item.event] || 99;
  };

  return (
    getOrder(a) - getOrder(b) ||
    new Date(a.timestamp) - new Date(b.timestamp)
  );
});

    res.json({
      status: "ok",
      report_title: "Aegis Link Security Incident Report",
      report_id: `RPT-${incident.incident_ref || incident.id}`,
      generated_at: new Date().toISOString(),
      generated_at_display: formatReportTime(
  new Date(),
  companyTimezone
),

      incident: {
        id: incident.id,
        incident_ref: incident.incident_ref,
        status: incident.status,
        priority: incident.priority,
        site: incident.site_name,
        site_location: incident.site_location,
        guard: incident.guard_name,
        trigger_time: incident.trigger_time,
        trigger_time_display: formatReportTime(
  incident.trigger_time,
  companyTimezone
),
        resolved_time: incident.resolved_time,
        resolved_time_display: formatReportTime(
  incident.resolved_time,
  companyTimezone
),
        duration_seconds: durationMs ? Math.floor(durationMs / 1000) : null,
        duration_display: formatDuration(durationMs),
        ai_summary: incident.ai_summary,
        needs_support: incident.needs_support,
        incident_latitude: incident.incident_latitude,
incident_longitude: incident.incident_longitude,
incident_accuracy: incident.incident_accuracy,
incident_battery_level: incident.incident_battery_level,
incident_address: incident.incident_address,
incident_location_timestamp: incident.incident_location_timestamp,
incident_location_timestamp_display: formatReportTime(
  incident.incident_location_timestamp,
  companyTimezone
),
      },

      timeline,

      questionnaire: canonicalQuestionnaire ? {snapshotId:canonicalQuestionnaire.snapshotId,versionId:canonicalQuestionnaire.versionId,digest:canonicalQuestionnaire.digest,submitted:canonicalQuestionnaire.submitted} : null,
      guard_responses: guardResponses.map((row) => ({
        question_key: row.question_key,
        position: row.position, required: row.required, type: row.type,
        provenance: row.provenance, omitted: row.omitted, submitted: row.submitted,
        question_text: row.question_text,
        answer: row.answer,
        created_at: row.created_at,
        created_at_display: formatReportTime(
  row.created_at,
  companyTimezone
),
      })),

      investigation: resolution
        ? {
            supervisor_name: resolution.supervisor_name,
            supervisor_notes: resolution.supervisor_notes,
            guard_contact_name: resolution.guard_contacted_name,
            guard_notes: resolution.guard_notes,
            residence_contact_name: resolution.residence_contacted_name,
            residence_notes: resolution.residence_notes,
            admin_notes: resolution.admin_notes,
            approved_by: resolution.approved_by,
            approved_at: resolution.approved_at,
            approved_at_display: formatReportTime(
  resolution.approved_at,
  companyTimezone
),
          }
        : null,
    });
  } catch (err) {
    console.error("INCIDENT_REPORT_READ_FAILED");

    res.status(500).json({
      status: "error",
      message: "Failed to generate incident report",
      code: "INCIDENT_REPORT_UNAVAILABLE",
    });
  }
});

function escapeHtml(value) {
  if (value === null || value === undefined) return "-";

  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

app.get(
  "/incidents/:id/report/pdf",
  requireAuth,
  async (req, res) => {
  let browser;

  try {
    const incidentId = Number(req.params.id);

if (
  !Number.isInteger(incidentId) ||
  incidentId <= 0
) {
  return res.status(400).json({
    status: "error",
    message: "Invalid incident id",
  });
}

// Never forward bearer credentials to a client-controlled Host/Forwarded header.
const reportResponse = await fetch(
  `http://127.0.0.1:${Number(process.env.PORT) || 8080}/incidents/${incidentId}/report`,
  {
    headers: {
      Authorization: req.headers.authorization,
    },
  }
);

    const data = await reportResponse.json();

    if (data.status !== "ok") {
      return res.status(404).json({
        status: "error",
        message: "Report data not found",
      });
    }

    const timelineHtml = data.timeline
      .map(
        (item) => `
          <tr>
            <td>${escapeHtml(item.display_time)}</td>
            <td>${escapeHtml(
              item.event === "Voice Call online"
                ? "Voice Call Completed"
                : item.event
            )}</td>
          </tr>
        `
      )
      .join("");

    const responsesHtml = data.guard_responses
      .map(
        (item) => `
          <div style="margin-bottom:12px">
            <strong>${escapeHtml(item.question_text)}</strong><br/>
            <small>${escapeHtml(item.provenance || "Legacy response")}${escapeHtml(item.position ? " · Question " + item.position : "")}${escapeHtml(item.required === false ? " · Optional" : "")}</small><br/>
            ${escapeHtml(item.answer)}
          </div>
        `
      )
      .join("");

      const incidentLocationHtml =
  data.incident?.incident_latitude && data.incident?.incident_longitude
    ? `
      <h2>Incident Location</h2>

      <div class="summary-grid">
        <div class="summary-item">
          <span class="label">Address</span>
          <span class="value">${escapeHtml(data.incident.incident_address)}</span>
        </div>

        <div class="summary-item">
          <span class="label">Coordinates</span>
          <span class="value">
            ${escapeHtml(data.incident.incident_latitude)}, ${escapeHtml(data.incident.incident_longitude)}
          </span>
        </div>

        <div class="summary-item">
          <span class="label">Accuracy</span>
          <span class="value">${escapeHtml(data.incident.incident_accuracy)}m</span>
        </div>

        <div class="summary-item">
          <span class="label">Battery</span>
          <span class="value">${escapeHtml(data.incident.incident_battery_level)}%</span>
        </div>

        <div class="summary-item">
          <span class="label">Snapshot Time</span>
          <span class="value">${escapeHtml(data.incident.incident_location_timestamp_display)}</span>
        </div>

        <div class="summary-item">
          <span class="label">Map</span>
          <span class="value">
            https://www.google.com/maps?q=${escapeHtml(data.incident.incident_latitude)},${escapeHtml(data.incident.incident_longitude)}
          </span>
        </div>
      </div>
    `
    : "";

    const html = `
      <html>
        <head>
          <title>${escapeHtml(data.report_title)}</title>
          <style>
            @page { margin: 16mm; }

            body {
              font-family: Arial, sans-serif;
              color: #111;
              margin: 0;
              padding: 28px 34px;
              box-sizing: border-box;
            }

            .report-header {
              display: flex;
              align-items: center;
              justify-content: space-between;
              border-bottom: 3px solid #111827;
              padding-bottom: 18px;
              margin-bottom: 28px;
            }

            .brand-title h1 {
              margin: 0;
              font-size: 28px;
              letter-spacing: 1px;
            }

            .brand-title p {
              margin: 4px 0 0;
              color: #555;
              font-size: 14px;
            }

            .report-meta {
              text-align: right;
              font-size: 13px;
              color: #444;
            }

            .summary-grid {
              display: grid;
              grid-template-columns: 1fr 1fr;
              gap: 10px 28px;
              margin-bottom: 28px;
            }

            .summary-item {
              border-bottom: 1px solid #eee;
              padding-bottom: 8px;
            }

            .label {
              display: block;
              font-size: 11px;
              text-transform: uppercase;
              color: #666;
              letter-spacing: .6px;
              margin-bottom: 3px;
            }

            .value {
              font-size: 15px;
              font-weight: 600;
            }

            h2 {
              margin-top: 30px;
              border-bottom: 1px solid #ddd;
              padding-bottom: 8px;
              font-size: 18px;
            }

            table {
              width: 100%;
              border-collapse: collapse;
              margin-top: 10px;
            }

            td {
              border-bottom: 1px solid #eee;
              padding: 9px 8px;
              font-size: 14px;
              vertical-align: top;
            }

            .notes {
              white-space: pre-line;
              line-height: 1.5;
            }

            .footer {
              margin-top: 36px;
              padding-top: 14px;
              border-top: 1px solid #ddd;
              font-size: 12px;
              color: #555;
              display: flex;
              justify-content: space-between;
            }
          </style>
        </head>

        <body>
          <div class="report-header">
            <div class="brand-title">
              <h1>AEGIS LINK</h1>
              <p>Security Operations Platform</p>
            </div>

            <div class="report-meta">
              <strong>Security Incident Report</strong><br/>
              Report ID: ${escapeHtml(data.report_id)}<br/>
              Generated: ${escapeHtml(data.generated_at_display)}<br/>
              Generated By: System
            </div>
          </div>

          <div class="summary-grid">
            <div class="summary-item">
              <span class="label">Incident Ref</span>
              <span class="value">${escapeHtml(data.incident.incident_ref)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Duration</span>
              <span class="value">${escapeHtml(data.incident.duration_display)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Site</span>
              <span class="value">${escapeHtml(data.incident.site)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Guard</span>
              <span class="value">${escapeHtml(data.incident.guard)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Status</span>
              <span class="value">${escapeHtml(data.incident.status)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Priority</span>
              <span class="value">${escapeHtml(data.incident.priority)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Triggered</span>
              <span class="value">${escapeHtml(data.incident.trigger_time_display)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Resolved</span>
              <span class="value">${escapeHtml(data.incident.resolved_time_display)}</span>
            </div>
          </div>

          ${incidentLocationHtml}

          <h2>Incident Timeline</h2>
          <table>${timelineHtml}</table>

          <h2>Guard Responses</h2>
          <p>Questionnaire version: ${escapeHtml(data.questionnaire?.versionId || "Legacy unversioned")}</p>
          ${responsesHtml}

          <h2>Investigation Notes</h2>

          <p><strong>Supervisor:</strong> ${escapeHtml(data.investigation?.supervisor_name)}</p>

          <p><strong>Supervisor Notes:</strong><br/>
            <span class="notes">${escapeHtml(data.investigation?.supervisor_notes)}</span>
          </p>

          <p><strong>Guard Notes:</strong><br/>
            <span class="notes">${escapeHtml(data.investigation?.guard_notes)}</span>
          </p>

          <p><strong>Residence Notes:</strong><br/>
            <span class="notes">${escapeHtml(data.investigation?.residence_notes)}</span>
          </p>

          <p><strong>Admin Notes:</strong><br/>
            <span class="notes">${escapeHtml(data.investigation?.admin_notes)}</span>
          </p>

          <h2>Resolution Summary</h2>

          <p><strong>Approved By:</strong> ${escapeHtml(data.investigation?.approved_by)}</p>
          <p><strong>Approved At:</strong> ${escapeHtml(data.investigation?.approved_at_display)}</p>

          <div class="footer">
            <span>Aegis Link Security Operations Platform</span>
            <span>Generated Automatically</span>
          </div>
        </body>
      </html>
    `;

    browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', request => /^(data:|about:)/.test(request.url()) ? request.continue() : request.abort());

    await page.setContent(html, {
      waitUntil: "networkidle0",
    });

    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
    });

    await browser.close();

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${data.report_id}.pdf"`
    );

    res.send(pdfBuffer);
  } catch (err) {
    if (browser) {
      await browser.close();
    }

    console.error("INCIDENT_PDF_RENDER_FAILED");

    res.status(500).json({
      status: "error",
      message: "Failed to generate PDF report",
      code: "INCIDENT_PDF_RENDER_FAILED",
    });
  }
});


// ----------------------------------------------------------
// QR PATROL POINTS API
// ----------------------------------------------------------

app.get(
  "/settings/sites/:siteId/patrol-points",
  requireAuth,
  async (req, res) => {
    try {
      const siteId = Number(req.params.siteId);
      const tenantBypass = false;

      if (!Number.isInteger(siteId) || siteId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Invalid site ID",
        });
      }

      const siteResult = await pool.query(
        `
        SELECT id
        FROM sites
        WHERE id = $1
          AND (
            $2::boolean IS FALSE
            AND company_id = $3
          )
        `,
        [
          siteId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (siteResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      const result = await pool.query(
        `
        SELECT
          id,
          site_id,
          point_name,
          point_description,
          (qr_token IS NOT NULL) AS qr_generated,
          expected_interval_minutes,
          active,
          created_at
        FROM patrol_points
        WHERE site_id = $1
          AND active = true
        ORDER BY id ASC
        `,
        [siteId]
      );

      return res.json({
        status: "ok",
        points: result.rows,
      });
    } catch (err) {
      console.error("Load patrol points error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to load patrol points",
      });
    }
  }
);

app.get(
  "/guard/patrols/board",
  requireGuardAuth,
  async (req, res) => {
    try {
      const guard_id = req.guard.guard_id;
      const session_id = req.guard.session_id;

      const sessionResult = await pool.query(
      `
      SELECT
        gs.id AS session_id,
        gs.guard_id,
        gs.site_id,
        s.company_id,
        gs.login_time,
        gs.logout_time,
        gs.scheduled_shift_start,
        gs.scheduled_shift_end,
        gs.scheduled_shift_label,
        g.full_name AS guard_name,
        s.name AS site_name,
        s.location AS site_location
      FROM guard_sessions gs
      LEFT JOIN guards g
        ON g.id = gs.guard_id
      LEFT JOIN sites s
        ON s.id = gs.site_id
      WHERE gs.id = $1
        AND gs.guard_id = $2
        AND gs.logout_time IS NULL
      LIMIT 1
      `,
      [session_id, guard_id]
    );

    if (sessionResult.rows.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "Active guard session not found",
      });
    }

    const session = sessionResult.rows[0];
    const companyTimezone = await getCompanyTimezone(session.company_id);

    const boardResult = await pool.query(
      `
      WITH active_session AS (
        SELECT
          $1::int AS guard_id,
          $2::int AS session_id,
          $3::int AS site_id,
          $5::timestamp AS scheduled_shift_start,
          $6::timestamp AS scheduled_shift_end
      ),

      latest_reactivation AS (
        SELECT MAX(ended_at AT TIME ZONE $4::text) AS resumed_at
        FROM company_inactive_intervals
        WHERE company_id = $7::int
          AND ended_at IS NOT NULL
      ),

      operational_window AS (
        SELECT
          GREATEST(
            CASE
              WHEN scheduled_shift_start IS NOT NULL
                AND scheduled_shift_end IS NOT NULL
                AND scheduled_shift_end > scheduled_shift_start
                THEN scheduled_shift_start
              ELSE (NOW() AT TIME ZONE $4::text)::date::timestamp
            END,
            COALESCE(
              (SELECT resumed_at FROM latest_reactivation),
              '-infinity'::timestamp
            )
          ) AS window_start,
          CASE
            WHEN scheduled_shift_start IS NOT NULL
              AND scheduled_shift_end IS NOT NULL
              AND scheduled_shift_end > scheduled_shift_start
              THEN scheduled_shift_end
            ELSE ((NOW() AT TIME ZONE $4::text)::date + INTERVAL '1 day')
          END AS window_end,
          (
            scheduled_shift_start IS NOT NULL
            AND scheduled_shift_end IS NOT NULL
            AND scheduled_shift_end > scheduled_shift_start
          ) AS has_scheduled_shift
        FROM active_session
      ),

      recurring_slots AS (
        SELECT
          NULL::integer AS schedule_instance_id,
          ps.id AS schedule_id,
          'recurring' AS schedule_type,
          ps.site_id,
          ps.patrol_point_id AS point_id,
          pp.point_name AS checkpoint,
          ps.reminder_minutes_before,
          gs.expected_slot AS scheduled_at
        FROM patrol_schedules ps

        JOIN patrol_points pp
          ON pp.id = ps.patrol_point_id
          AND pp.active = true

        CROSS JOIN LATERAL (
          SELECT
            (
              (ps.created_at AT TIME ZONE $4::text)::date
              + ps.start_time
            ) AS anchor_time
        ) w

        CROSS JOIN LATERAL generate_series(
          w.anchor_time,
          w.anchor_time + INTERVAL '365 days',
          (ps.interval_hours || ' hours')::interval
        ) AS gs(expected_slot)

        WHERE ps.schedule_type = 'recurring'
          AND ps.active = true
          AND ps.site_id = (SELECT site_id FROM active_session)
          AND ps.start_time IS NOT NULL
          AND ps.interval_hours IS NOT NULL
          AND gs.expected_slot >= (SELECT window_start FROM operational_window)
          AND gs.expected_slot < (SELECT window_end FROM operational_window)
          AND is_company_operational_at($7::int, gs.expected_slot, $4::text)
      ),

      manual_slots AS (
        SELECT
          ps.id AS schedule_instance_id,
          ps.id AS schedule_id,
          'manual' AS schedule_type,
          ps.site_id,
          ps.patrol_point_id AS point_id,
          pp.point_name AS checkpoint,
          ps.reminder_minutes_before,
          (ps.scheduled_date::timestamp + ps.scheduled_time) AS scheduled_at
        FROM patrol_schedules ps

        JOIN patrol_points pp
          ON pp.id = ps.patrol_point_id
          AND pp.active = true

        WHERE ps.schedule_type = 'manual'
          AND ps.active = true
          AND ps.site_id = (SELECT site_id FROM active_session)
          AND (ps.scheduled_date::timestamp + ps.scheduled_time)
            >= (SELECT window_start FROM operational_window)
          AND (ps.scheduled_date::timestamp + ps.scheduled_time)
            < (SELECT window_end FROM operational_window)
          AND is_company_operational_at(
            $7::int,
            ps.scheduled_date::timestamp + ps.scheduled_time,
            $4::text
          )
      ),

      random_slots AS (
        SELECT
          rpo.id AS schedule_instance_id,
          rpo.id AS schedule_id,
          'random' AS schedule_type,
          rpo.site_id,
          rpo.patrol_point_id AS point_id,
          pp.point_name AS checkpoint,
          ${PATROL_TIMING.revealMinutesBefore}::int AS reminder_minutes_before,
          rpo.scheduled_at
        FROM random_patrol_occurrences rpo
        INNER JOIN random_patrol_days rpd ON rpd.id = rpo.random_patrol_day_id
        INNER JOIN patrol_points pp
          ON pp.id = rpo.patrol_point_id AND pp.active = TRUE
        WHERE rpo.site_id = (SELECT site_id FROM active_session)
          AND rpo.company_id = $7::int
          AND rpd.company_id = $7::int
          AND rpo.scheduled_at >= (SELECT window_start FROM operational_window)
          AND rpo.scheduled_at < (SELECT window_end FROM operational_window)
          AND is_company_operational_at($7::int, rpo.scheduled_at, $4::text)
          AND (NOW() AT TIME ZONE $4::text) >=
            rpo.scheduled_at - INTERVAL '${PATROL_TIMING.revealMinutesBefore} minutes'
      ),

      patrol_items AS (
        SELECT * FROM recurring_slots
        UNION ALL
        SELECT * FROM manual_slots
        UNION ALL
        SELECT * FROM random_slots
      ),

      enriched AS (
        SELECT
          pi.*,

          (
            pi.scheduled_at - INTERVAL '${PATROL_TIMING.scanOpenMinutesBefore} minutes'
          ) AS scan_available_from,

          CASE
            WHEN ow.has_scheduled_shift
              THEN LEAST(
                pi.scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes',
                ow.window_end
              )
            ELSE pi.scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes'
          END AS scan_available_until,

          CASE
            WHEN ow.has_scheduled_shift
              THEN LEAST(
                pi.scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes',
                ow.window_end
              )
            ELSE pi.scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes'
          END AS missed_at,

          EXISTS (
            SELECT 1
            FROM patrol_logs pl
            WHERE pl.site_id = pi.site_id
              AND pl.point_id = pi.point_id
              AND COALESCE(pl.schedule_type, pi.schedule_type) = pi.schedule_type
              AND (
                pi.schedule_type = 'manual'
                AND pl.schedule_id = pi.schedule_id
                OR
                pi.schedule_type = 'recurring'
                AND pl.scheduled_at = pi.scheduled_at
                OR
                pi.schedule_type = 'random'
                AND pl.random_occurrence_id = pi.schedule_id
              )
          ) AS already_completed
        FROM patrol_items pi
        CROSS JOIN operational_window ow
      )

      SELECT
        schedule_instance_id,
        schedule_id,
        schedule_type,
        site_id,
        point_id,
        checkpoint,
        reminder_minutes_before,
        to_char(scheduled_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS scheduled_at,
        to_char(scan_available_from, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS scan_available_from,
        to_char(scan_available_until, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS scan_available_until,

        CASE
          WHEN already_completed = true
            THEN 'completed'

          WHEN (NOW() AT TIME ZONE $4::text) < scan_available_from
            THEN 'scheduled'

          WHEN (NOW() AT TIME ZONE $4::text) >= scan_available_from
            AND (NOW() AT TIME ZONE $4::text) < scheduled_at
            THEN 'due_soon'

          WHEN (NOW() AT TIME ZONE $4::text) >= scheduled_at
            AND (NOW() AT TIME ZONE $4::text) < missed_at
            THEN 'overdue'

          WHEN (NOW() AT TIME ZONE $4::text) >= missed_at
            THEN 'missed'

          ELSE 'scheduled'
        END AS status,

        CASE
          WHEN already_completed = true THEN false
          WHEN (NOW() AT TIME ZONE $4::text) >= scan_available_from
            AND (NOW() AT TIME ZONE $4::text) < missed_at
            THEN true
          ELSE false
        END AS scan_enabled,

        FLOOR(
          EXTRACT(
            EPOCH FROM (
              (NOW() AT TIME ZONE $4::text) - scheduled_at
            )
          ) / 60
        )::int AS minutes_delta

      FROM enriched

      ORDER BY scheduled_at ASC, point_id ASC
      `,
      [
        guard_id,
        session_id,
        session.site_id,
        companyTimezone,
        session.scheduled_shift_start,
        session.scheduled_shift_end,
        session.company_id,
      ]
    );

    const completedResult = await pool.query(
  `
  SELECT
    pl.id,
    pl.site_id,
    pl.point_id,
    pp.point_name AS checkpoint,
    COALESCE(pl.schedule_type, 'recurring') AS schedule_type,
    pl.schedule_id,
    pl.scheduled_at,
    pl.patrol_time,
    pl.delay_minutes,
    pl.completion_status,
    pl.was_missed,
    pl.latitude,
    pl.longitude,
    pl.accuracy,
    CASE
      WHEN pl.completion_status = 'completed_late'
        THEN 'completed_late'
      ELSE 'completed'
    END AS status,
    false AS scan_enabled
  FROM patrol_logs pl
  LEFT JOIN patrol_points pp
    ON pp.id = pl.point_id
  WHERE pl.guard_id = $1
    AND pl.site_id = $2
    AND is_company_operational_at($5::int, pl.scheduled_at, $6::text)
    AND (
      (
        $3::timestamp IS NOT NULL
        AND $4::timestamp IS NOT NULL
        AND $4::timestamp > $3::timestamp
        AND pl.scheduled_at >= GREATEST(
          $3::timestamp,
          COALESCE(
            (
              SELECT MAX(ended_at AT TIME ZONE $6::text)
              FROM company_inactive_intervals
              WHERE company_id = $5::int
                AND ended_at IS NOT NULL
            ),
            '-infinity'::timestamp
          )
        )
        AND pl.scheduled_at < $4::timestamp
      )
      OR
      (
        NOT (
          $3::timestamp IS NOT NULL
          AND $4::timestamp IS NOT NULL
          AND $4::timestamp > $3::timestamp
        )
        AND pl.patrol_time >= NOW() - INTERVAL '24 hours'
      )
    )
  ORDER BY pl.patrol_time DESC
  LIMIT 20
  `,
  [
    guard_id,
    session.site_id,
    session.scheduled_shift_start,
    session.scheduled_shift_end,
    session.company_id,
    companyTimezone,
  ]
);

    res.json({
      status: "ok",
      guard: {
        id: session.guard_id,
        name: session.guard_name,
      },
      session: {
        id: session.session_id,
        site_id: session.site_id,
        login_time: session.login_time,
        scheduled_shift_start: session.scheduled_shift_start,
        scheduled_shift_end: session.scheduled_shift_end,
        scheduled_shift_label: session.scheduled_shift_label,
      },
      site: {
        id: session.site_id,
        name: session.site_name,
        location: session.site_location,
      },
      patrols: boardResult.rows,
      completed_patrols: completedResult.rows,
    });
  } catch (err) {
    console.error("Guard patrol board error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "Failed to load guard patrol board",
      detail: "The request could not be completed.",
    });
  }
});

// ==========================
// Push Notifications
// ==========================

app.get("/push/vapid-public-key", (req, res) => {
  res.json({
    status: "ok",
    publicKey: process.env.VAPID_PUBLIC_KEY,
  });
});

app.post("/push/subscribe", requireGuardAuth, async (req, res) => {
  try {
    const {
      subscription,
      user_agent,
      device_name,
    } = req.body;

    const {
      guard_id,
      session_id,
      site_id,
      access_mode,
      access_expires_at,
    } = req.guard;

    if (!subscription) {
      return res.status(400).json({
        status: "error",
        message: "subscription is required",
      });
    }

    if (
      !subscription.endpoint ||
      !subscription.keys ||
      !subscription.keys.p256dh ||
      !subscription.keys.auth
    ) {
      return res.status(400).json({
        status: "error",
        message: "Invalid push subscription payload",
      });
    }

    if (
  access_mode ===
    ACCESS_MODE_READ_ONLY ||
  isTemporaryAccessExpired(
    access_expires_at
  )
) {
  return res.status(403).json({
    status: "error",
    code: "READ_ONLY_ACCESS",
    message:
      "Push subscriptions are disabled for read-only access",
  });
}

    const result = await pool.query(
      `
      INSERT INTO push_subscriptions (
        guard_id,
        session_id,
        site_id,
        endpoint,
        p256dh,
        auth,
        user_agent,
        device_name,
        active,
        created_at,
        last_seen
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, NOW(), NOW())
      ON CONFLICT (endpoint)
      DO UPDATE SET
        guard_id = EXCLUDED.guard_id,
        session_id = EXCLUDED.session_id,
        site_id = EXCLUDED.site_id,
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        user_agent = EXCLUDED.user_agent,
        device_name = EXCLUDED.device_name,
        active = TRUE,
        last_seen = NOW()
      RETURNING id, guard_id, session_id, site_id, active, created_at, last_seen
      `,
      [
        guard_id,
        session_id,
        site_id,
        subscription.endpoint,
        subscription.keys.p256dh,
        subscription.keys.auth,
        user_agent || req.headers["user-agent"] || null,
        device_name || null,
      ]
    );

    res.json({
      status: "ok",
      message: "Push subscription saved",
      subscription: result.rows[0],
    });
  } catch (err) {
    console.error("Push subscribe error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "Failed to save push subscription",
      detail: "The request could not be completed.",
    });
  }
});

app.post("/push/unsubscribe", requireGuardAuth, async (req, res) => {
  try {
    const { endpoint } = req.body || {};
    const { guard_id, session_id } = req.guard;

    const result = await pool.query(
      `
      UPDATE push_subscriptions
      SET active = FALSE, last_seen = NOW()
      WHERE guard_id = $1
        AND session_id = $2
        AND active = TRUE
        AND ($3::text IS NULL OR endpoint = $3)
      RETURNING id
      `,
      [guard_id, session_id, endpoint || null]
    );

    return res.json({
      status: "ok",
      deactivated_count: result.rowCount,
    });
  } catch (err) {
    console.error("Push unsubscribe error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return res.status(500).json({
      status: "error",
      message: "Failed to deactivate push subscription",
      detail: "The request could not be completed.",
    });
  }
});

async function sendPushNotificationToGuard({
  guardId,
  sessionId,
  siteId,
  payload,
  ttlSeconds = 900,
}) {
  const subscriptions = await pool.query(
    `
    SELECT ps.*, s.company_id
    FROM push_subscriptions ps
    JOIN guard_sessions gs
      ON gs.id = ps.session_id
      AND gs.guard_id = ps.guard_id
      AND gs.site_id = ps.site_id
    JOIN sites s ON s.id = ps.site_id AND s.status <> 'archived'
    JOIN guards current_guard ON current_guard.id=ps.guard_id
    JOIN sites current_assignment ON current_assignment.id=current_guard.site_id AND current_assignment.company_id=s.company_id AND current_assignment.status <> 'archived'
    JOIN companies c
      ON c.id = s.company_id
      AND c.status IN ('active', 'pilot')
    WHERE ps.guard_id = $1
      AND ps.session_id = $2
      AND ps.site_id = $3
      AND ps.active = TRUE
      AND gs.logout_time IS NULL
      AND (
        gs.scheduled_shift_end IS NULL
        OR gs.scheduled_shift_end + INTERVAL '15 minutes'
           > (NOW() AT TIME ZONE 'Europe/Athens')
      )
    `,
    [guardId, sessionId, siteId]
  );

  if (subscriptions.rows.length === 0) {
    return {
      status: "no_subscriptions",
      sent: [],
    };
  }

  const results = [];

  for (const sub of subscriptions.rows) {
    try {
      await webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.p256dh,
            auth: sub.auth,
          },
        },
        JSON.stringify(payload),
        {
          TTL: ttlSeconds,
          urgency: "high",
        }
      );

      results.push({
        subscription_id: sub.id,
        success: true,
      });
    } catch (err) {
      console.error("Push send error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      if (err.statusCode === 404 || err.statusCode === 410) {
        await pool.query(
          `UPDATE push_subscriptions
           SET active = FALSE, last_seen = NOW()
           WHERE id = $1`,
          [sub.id]
        );
      }

      results.push({
        subscription_id: sub.id,
        success: false,
        error: "PUSH_DELIVERY_FAILED",
      });
    }
  }

  const resultsByCompany = new Map();
  subscriptions.rows.forEach((sub, index) => {
    const companyId = Number(sub.company_id);
    const current = resultsByCompany.get(companyId) || {
      sentCount: 0,
      failedCount: 0,
      error: null,
    };
    if (results[index]?.success) {
      current.sentCount += 1;
    } else {
      current.failedCount += 1;
      current.error = results[index]?.error || current.error;
    }
    resultsByCompany.set(companyId, current);
  });

  for (const [companyId, delivery] of resultsByCompany) {
    await systemStatusService
      .recordTenantPush(companyId, delivery)
      .catch((err) => console.error("Push health telemetry error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'}));
  }

  return {
    status: "ok",
    sent: results,
    sent_count: results.filter((result) => result.success).length,
    failed_count: results.filter((result) => !result.success).length,
  };
}

async function sendPatrolReminderPushIfNeeded({
  guardId,
  sessionId,
  siteId,
  scheduleId,
  scheduleType,
  scheduledAt,
  checkpoint,
  siteName,
  reminderAt,
}) {
  const notificationType = "patrol_reminder";

  const existing = await pool.query(
    `
    SELECT id
    FROM patrol_push_notifications
    WHERE guard_id = $1
      AND site_id = $2
      AND schedule_id = $3
      AND schedule_type = $4
      AND scheduled_at = $5::timestamp
      AND notification_type = $6
    LIMIT 1
    `,
    [
      guardId,
      siteId,
      scheduleId,
      scheduleType,
      scheduledAt,
      notificationType,
    ]
  );

  if (existing.rows.length > 0) {
    return {
      status: "already_sent",
    };
  }

  const payload = {
  title: "Patrol Reminder",
  body: `${siteName || "Site"} · ${checkpoint || "Checkpoint"}\nPatrol scheduled in 15 minutes.`,
  url: "patrol.html",
  schedule_id: scheduleId,
  schedule_type: scheduleType,
  scheduled_at: scheduledAt,
};

  const pushResult = await sendPushNotificationToGuard({
    guardId,
    sessionId,
    siteId,
    payload,
    ttlSeconds: 900,
  });

  if ((pushResult.sent_count || 0) === 0) {
    return { status: "not_delivered", pushResult };
  }

  await pool.query(
    `
    INSERT INTO patrol_push_notifications (
      guard_id,
      session_id,
      site_id,
      schedule_id,
      schedule_type,
      scheduled_at,
      notification_type,
      sent_at,
      created_at
    )
    VALUES ($1, $2, $3, $4, $5, $6::timestamp, $7, NOW(), NOW())
    ON CONFLICT (
      guard_id,
      site_id,
      schedule_id,
      schedule_type,
      scheduled_at,
      notification_type
    )
    DO NOTHING
    `,
    [
      guardId,
      sessionId,
      siteId,
      scheduleId,
      scheduleType,
      scheduledAt,
      notificationType,
    ]
  );

  return {
    status: "sent",
    pushResult,
  };
}

let patrolPushSchedulerRunning = false;

async function runPatrolPushScheduler() {
  if (patrolPushSchedulerRunning) {
    return;
  }

  patrolPushSchedulerRunning = true;
  const runStartedAt = Date.now();
  let duePatrols = 0;
  let delivered = 0;
  let failed = 0;

  try {
    const dueSoonResult = await pool.query(
      `
      WITH active_sessions AS (
        SELECT DISTINCT ON (gs.guard_id, gs.site_id)
          gs.id AS session_id,
          gs.guard_id,
          gs.site_id,
          gs.scheduled_shift_start,
          gs.scheduled_shift_end,
          s.name AS site_name,
          s.company_id,
          COALESCE(c.timezone, 'Europe/Athens') AS timezone
        FROM guard_sessions gs
INNER JOIN guards g
  ON g.id = gs.guard_id
LEFT JOIN sites s
  ON s.id = gs.site_id
LEFT JOIN companies c
  ON c.id = s.company_id
WHERE gs.logout_time IS NULL
  AND g.access_mode = 'standard'
  AND c.status IN ('active', 'pilot') AND s.status <> 'archived'
  AND EXISTS(SELECT 1 FROM sites current_assignment WHERE current_assignment.id=g.site_id AND current_assignment.company_id=s.company_id AND current_assignment.status <> 'archived')
  AND (
    gs.scheduled_shift_end IS NULL
    OR gs.scheduled_shift_end + INTERVAL '15 minutes'
       > (NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))
  )
ORDER BY
  gs.guard_id,
  gs.site_id,
  gs.last_heartbeat DESC,
  gs.id DESC
      ),

      recurring_slots AS (
        SELECT
          NULL::integer AS schedule_instance_id,
          ps.id AS schedule_id,
          'recurring' AS schedule_type,
          ps.site_id,
          ps.patrol_point_id AS point_id,
          pp.point_name AS checkpoint,
          ps.reminder_minutes_before,
          COALESCE(c.timezone, 'Europe/Athens') AS timezone,
          gs.expected_slot AS scheduled_at
        FROM patrol_schedules ps

        JOIN patrol_points pp
          ON pp.id = ps.patrol_point_id
          AND pp.active = true

        INNER JOIN sites s ON s.id = ps.site_id
        INNER JOIN companies c ON c.id = s.company_id

        CROSS JOIN LATERAL (
          SELECT
            (
              (ps.created_at AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))::date
              + ps.start_time
            ) AS anchor_time,
            (NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))::date AS day_start,
            ((NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))::date + INTERVAL '1 day') AS day_end
        ) w

        CROSS JOIN LATERAL generate_series(
          w.anchor_time,
          w.anchor_time + INTERVAL '365 days',
          (ps.interval_hours || ' hours')::interval
        ) AS gs(expected_slot)

        WHERE ps.schedule_type = 'recurring'
          AND c.status IN ('active', 'pilot') AND s.status <> 'archived'
          AND ps.active = true
          AND ps.start_time IS NOT NULL
          AND ps.interval_hours IS NOT NULL
          AND gs.expected_slot >= w.day_start
          AND gs.expected_slot < w.day_end
          AND is_company_operational_at(
            c.id,
            gs.expected_slot,
            COALESCE(c.timezone, 'Europe/Athens')
          )
      ),

      manual_slots AS (
        SELECT
          ps.id AS schedule_instance_id,
          ps.id AS schedule_id,
          'manual' AS schedule_type,
          ps.site_id,
          ps.patrol_point_id AS point_id,
          pp.point_name AS checkpoint,
          ps.reminder_minutes_before,
          COALESCE(c.timezone, 'Europe/Athens') AS timezone,
          (ps.scheduled_date::timestamp + ps.scheduled_time) AS scheduled_at
        FROM patrol_schedules ps

        JOIN patrol_points pp
          ON pp.id = ps.patrol_point_id
          AND pp.active = true

        INNER JOIN sites s ON s.id = ps.site_id
        INNER JOIN companies c ON c.id = s.company_id

        WHERE ps.schedule_type = 'manual'
          AND c.status IN ('active', 'pilot') AND s.status <> 'archived'
          AND ps.active = true
          AND ps.scheduled_date = (NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))::date
          AND is_company_operational_at(
            c.id,
            ps.scheduled_date::timestamp + ps.scheduled_time,
            COALESCE(c.timezone, 'Europe/Athens')
          )
      ),

      random_slots AS (
        SELECT
          rpo.id AS schedule_instance_id,
          rpo.id AS schedule_id,
          'random' AS schedule_type,
          rpo.site_id,
          rpo.patrol_point_id AS point_id,
          pp.point_name AS checkpoint,
          ${PATROL_TIMING.revealMinutesBefore}::int AS reminder_minutes_before,
          rpd.timezone,
          rpo.scheduled_at
        FROM random_patrol_occurrences rpo
        INNER JOIN random_patrol_days rpd ON rpd.id = rpo.random_patrol_day_id
        INNER JOIN patrol_points pp ON pp.id = rpo.patrol_point_id AND pp.active = TRUE
        INNER JOIN sites s
          ON s.id = rpo.site_id
          AND s.company_id = rpo.company_id
        INNER JOIN companies c
          ON c.id = rpo.company_id
          AND c.status IN ('active', 'pilot')
        WHERE s.status <> 'archived'
          AND rpd.local_date = (NOW() AT TIME ZONE rpd.timezone)::date
          AND is_company_operational_at(rpo.company_id, rpo.scheduled_at, rpd.timezone)
      ),

      patrol_items AS (
        SELECT * FROM recurring_slots
        UNION ALL
        SELECT * FROM manual_slots
        UNION ALL
        SELECT * FROM random_slots
      ),

      enriched AS (
        SELECT
          pi.*,
          pi.scheduled_at - INTERVAL '${PATROL_TIMING.revealMinutesBefore} minutes' AS reminder_at
        FROM patrol_items pi
      )

      SELECT
        e.schedule_id,
        e.schedule_type,
        e.site_id,
        e.point_id,
        e.checkpoint,
        e.reminder_minutes_before,
        e.scheduled_at,
        e.reminder_at,
        active_sessions.guard_id,
        active_sessions.session_id,
        active_sessions.site_name
      FROM enriched e

      JOIN active_sessions
        ON active_sessions.site_id = e.site_id
        AND (
          active_sessions.scheduled_shift_start IS NULL
          OR active_sessions.scheduled_shift_end IS NULL
          OR active_sessions.scheduled_shift_end
            <= active_sessions.scheduled_shift_start
          OR (
            e.scheduled_at >= active_sessions.scheduled_shift_start
            AND e.scheduled_at < active_sessions.scheduled_shift_end
          )
        )

      WHERE (NOW() AT TIME ZONE e.timezone) >= e.reminder_at
        AND (NOW() AT TIME ZONE e.timezone) < e.scheduled_at

        AND NOT EXISTS (
          SELECT 1
          FROM patrol_logs pl
          WHERE pl.site_id = e.site_id
            AND pl.point_id = e.point_id
            AND COALESCE(pl.schedule_type, e.schedule_type) = e.schedule_type
            AND (
              e.schedule_type = 'manual'
              AND pl.schedule_id = e.schedule_id
              OR
              e.schedule_type = 'recurring'
              AND pl.scheduled_at = e.scheduled_at
              OR
              e.schedule_type = 'random'
              AND pl.random_occurrence_id = e.schedule_id
            )
        )

      ORDER BY e.scheduled_at ASC, e.point_id ASC
      `
    );

    duePatrols = dueSoonResult.rows.length;

    for (const patrol of dueSoonResult.rows) {
      const deliveryResult = await sendPatrolReminderPushIfNeeded({
        guardId: Number(patrol.guard_id),
        sessionId: Number(patrol.session_id),
        siteId: Number(patrol.site_id),
        scheduleId: Number(patrol.schedule_id),
        scheduleType: patrol.schedule_type,
        scheduledAt: patrol.scheduled_at,
        checkpoint: patrol.checkpoint,
        siteName: patrol.site_name,
        reminderAt: patrol.reminder_at,
      });
      if (deliveryResult.status === "sent" || deliveryResult.status === "already_sent") {
        delivered += 1;
      } else {
        failed += 1;
      }
    }

    await systemStatusService.recordPatrolSchedulerRun({
      status: failed > 0 ? "degraded" : "operational",
      metadata: {
        due_patrols: duePatrols,
        delivered,
        failed,
        duration_ms: Date.now() - runStartedAt,
      },
    });
  } catch (err) {
    console.error("Patrol push scheduler error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    await systemStatusService
      .recordPatrolSchedulerRun({
        status: "offline",
        error: err,
        metadata: {
          due_patrols: duePatrols,
          delivered,
          failed,
          duration_ms: Date.now() - runStartedAt,
        },
      })
      .catch((telemetryError) =>
        console.error("Patrol scheduler telemetry error:")
      );
  } finally {
    patrolPushSchedulerRunning = false;
  }
}

app.post("/push/test", requireGuardAuth, async (req, res) => {
  try {
    const {
      guard_id: guardId,
      session_id: sessionId,
      site_id: siteId,
    } = req.guard;

    const payload = {
      title: "Aegis Link",
      body: "Test Push Notification",
      url: "patrol.html",
    };

    const result = await sendPushNotificationToGuard({
      guardId,
      sessionId,
      siteId,
      payload,
      ttlSeconds: 60,
    });

    res.json({
      status: "ok",
      result,
    });
  } catch (err) {
    console.error("Push test error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "The request could not be completed.",
    });
  }
});

app.post("/patrol/scan", requireGuardAuth, async (req, res) => {
  try {
    const {
      schedule_id,
      schedule_type,
      qr_token,
      latitude,
      longitude,
      accuracy,
    } = req.body;

    const normalizedScheduleId = Number(schedule_id);
    const normalizedScheduleType = String(schedule_type || "").toLowerCase();
    const normalizedQrToken =
      typeof qr_token === "string" ? qr_token.trim() : "";

    if (
      !Number.isInteger(normalizedScheduleId) ||
      normalizedScheduleId <= 0 ||
      !normalizedQrToken
    ) {
      return res.status(400).json({
        status: "error",
        message: "A valid schedule_id and qr_token are required",
      });
    }

    const guardId = req.guard.guard_id;
    const sessionId = req.guard.session_id;
    const siteId = req.guard.site_id;
    const companyId = req.guard.company_id;
    const scheduledShiftStart = req.guard.scheduled_shift_start;
    const scheduledShiftEnd = req.guard.scheduled_shift_end;
    const companyTimezone = await getCompanyTimezone(companyId);

    const patrolResult = normalizedScheduleType === "random"
      ? await pool.query(
        `
        SELECT
          rpo.id AS schedule_id,
          'random' AS schedule_type,
          rpo.site_id,
          rpo.patrol_point_id AS point_id,
          pp.point_name,
          pp.qr_token,
          pp.active AS point_active,
          ${PATROL_TIMING.revealMinutesBefore}::int AS reminder_minutes_before,
          rpo.scheduled_at
        FROM random_patrol_occurrences rpo
        INNER JOIN random_patrol_days rpd ON rpd.id = rpo.random_patrol_day_id
        INNER JOIN patrol_points pp ON pp.id = rpo.patrol_point_id
        INNER JOIN sites s ON s.id = rpo.site_id
        WHERE rpo.id = $1
          AND rpo.site_id = $2
          AND rpo.company_id = $3
          AND rpd.company_id = $3
          AND s.company_id = $3
          AND pp.active = TRUE
        LIMIT 1
        `,
        [normalizedScheduleId, siteId, companyId]
      )
      : await pool.query(
        `
      SELECT
        ps.id AS schedule_id,
        ps.schedule_type,
        ps.site_id,
        ps.patrol_point_id AS point_id,
        pp.point_name,
        pp.qr_token,
        pp.active AS point_active,
        ps.reminder_minutes_before

      FROM patrol_schedules ps

      JOIN patrol_points pp
        ON pp.id = ps.patrol_point_id

      JOIN sites s
        ON s.id = ps.site_id

      WHERE ps.id = $1
        AND ps.site_id = $2
        AND s.company_id = $3
        AND ps.active = true
        AND pp.active = true
      LIMIT 1
        `,
        [normalizedScheduleId, siteId, companyId]
      );

    if (patrolResult.rows.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "Scheduled patrol not found or inactive",
      });
    }

    const patrol = patrolResult.rows[0];

    if (String(patrol.qr_token) !== normalizedQrToken) {
      return res.status(403).json({
        status: "error",
        message: "QR token does not match this patrol checkpoint",
      });
    }

    const windowResult = patrol.schedule_type === "random"
      ? await pool.query(
        `
        WITH occurrence_window AS (
          SELECT
            $1::timestamp AS scheduled_at,
            (NOW() AT TIME ZONE $2::text) AS local_now,
            $3::timestamp AS scheduled_shift_start,
            $4::timestamp AS scheduled_shift_end,
            (
              $3::timestamp IS NOT NULL
              AND $4::timestamp IS NOT NULL
              AND $4::timestamp > $3::timestamp
            ) AS has_scheduled_shift
        )
        SELECT
          scheduled_at,
          scheduled_at - INTERVAL '${PATROL_TIMING.scanOpenMinutesBefore} minutes' AS scan_available_from,
          CASE
            WHEN has_scheduled_shift
              THEN LEAST(
                scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes',
                scheduled_shift_end
              )
            ELSE scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes'
          END AS scan_available_until,
          local_now,
          CASE
            WHEN local_now < scheduled_at - INTERVAL '${PATROL_TIMING.scanOpenMinutesBefore} minutes' THEN 'scheduled'
            WHEN local_now >= CASE
              WHEN has_scheduled_shift
                THEN LEAST(
                  scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes',
                  scheduled_shift_end
                )
              ELSE scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes'
            END THEN 'missed'
            WHEN local_now < scheduled_at THEN 'due_soon'
            ELSE 'overdue'
          END AS current_status,
          GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (local_now - scheduled_at)) / 60))::int AS delay_minutes
        FROM occurrence_window
        WHERE (
          NOT has_scheduled_shift
          OR (
            scheduled_at >= scheduled_shift_start
            AND scheduled_at < scheduled_shift_end
          )
        )
          AND is_company_operational_at($5::int, scheduled_at, $2::text)
        `,
        [
          patrol.scheduled_at,
          companyTimezone,
          scheduledShiftStart,
          scheduledShiftEnd,
          companyId,
        ]
      )
      : await pool.query(
        `
      WITH schedule_context AS (
        SELECT
          ps.schedule_type,
          ps.scheduled_date,
          ps.scheduled_time,
          ps.interval_hours,
          ps.start_time,
          (NOW() AT TIME ZONE $2::text) AS local_now,
          $4::timestamp AS scheduled_shift_start,
          $5::timestamp AS scheduled_shift_end,
          (
            $4::timestamp IS NOT NULL
            AND $5::timestamp IS NOT NULL
            AND $5::timestamp > $4::timestamp
          ) AS has_scheduled_shift,
          (
            (ps.created_at AT TIME ZONE $2::text)::date
            + ps.start_time
          ) AS anchor_time
        FROM patrol_schedules ps
        WHERE ps.id = $1
          AND ps.site_id = $3
          AND ps.active = true
      ),

      recurring_index AS (
        SELECT
          sc.*,
          FLOOR(
            EXTRACT(EPOCH FROM (sc.local_now - sc.anchor_time))
            / (sc.interval_hours * 3600)
          )::bigint AS base_index
        FROM schedule_context sc
        WHERE sc.schedule_type = 'recurring'
          AND sc.start_time IS NOT NULL
          AND sc.interval_hours IS NOT NULL
          AND sc.interval_hours > 0
      ),

      candidate_occurrences AS (
        SELECT
          (sc.scheduled_date::timestamp + sc.scheduled_time) AS scheduled_at,
          sc.local_now,
          sc.scheduled_shift_start,
          sc.scheduled_shift_end,
          sc.has_scheduled_shift
        FROM schedule_context sc
        WHERE sc.schedule_type = 'manual'
          AND sc.scheduled_date IS NOT NULL
          AND sc.scheduled_time IS NOT NULL

        UNION ALL

        SELECT
          (
            ri.anchor_time
            + (candidate_index * ri.interval_hours) * INTERVAL '1 hour'
          ) AS scheduled_at,
          ri.local_now,
          ri.scheduled_shift_start,
          ri.scheduled_shift_end,
          ri.has_scheduled_shift
        FROM recurring_index ri
        CROSS JOIN LATERAL generate_series(
          GREATEST(ri.base_index, 0),
          GREATEST(ri.base_index + 1, 0)
        ) AS candidate(candidate_index)
      ),

      occurrence_windows AS (
        SELECT
          scheduled_at,
          (
            scheduled_at - INTERVAL '${PATROL_TIMING.scanOpenMinutesBefore} minutes'
          ) AS scan_available_from,
          CASE
            WHEN has_scheduled_shift
              THEN LEAST(
                scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes',
                scheduled_shift_end
              )
            ELSE scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes'
          END AS scan_available_until,
          CASE
            WHEN has_scheduled_shift
              THEN LEAST(
                scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes',
                scheduled_shift_end
              )
            ELSE scheduled_at + INTERVAL '${PATROL_TIMING.missedAfterMinutes} minutes'
          END AS missed_at,
          local_now,
          scheduled_shift_start,
          scheduled_shift_end,
          has_scheduled_shift
        FROM candidate_occurrences
      )

      SELECT
        scheduled_at,
        scan_available_from,
        scan_available_until,
        local_now,
        CASE
          WHEN local_now < scan_available_from THEN 'scheduled'
          WHEN local_now >= missed_at THEN 'missed'
          WHEN local_now < scheduled_at THEN 'due_soon'
          ELSE 'overdue'
        END AS current_status,
        GREATEST(
          0,
          FLOOR(
            EXTRACT(EPOCH FROM (local_now - scheduled_at)) / 60
          )
        )::int AS delay_minutes
      FROM occurrence_windows
      WHERE (
        NOT has_scheduled_shift
        OR (
          scheduled_at >= scheduled_shift_start
          AND scheduled_at < scheduled_shift_end
        )
      )
        AND is_company_operational_at($6::int, scheduled_at, $2::text)
      ORDER BY
        CASE
          WHEN local_now >= scan_available_from
            AND local_now < missed_at
            THEN 0
          ELSE 1
        END,
        ABS(EXTRACT(EPOCH FROM (local_now - scheduled_at))) ASC
      LIMIT 1
        `,
        [
          normalizedScheduleId,
          companyTimezone,
          siteId,
          scheduledShiftStart,
          scheduledShiftEnd,
          companyId,
        ]
      );

    if (windowResult.rows.length === 0) {
      return res.status(409).json({
        status: "error",
        message: "No valid patrol occurrence could be resolved",
        scan_enabled: false,
      });
    }

    const scanWindow = windowResult.rows[0];

    if (scanWindow.current_status === "scheduled") {
      return res.status(403).json({
        status: "error",
        message: "Scan not allowed yet",
        current_status: "scheduled",
        scan_enabled: false,
        scan_available_from: scanWindow.scan_available_from,
        scan_available_until: scanWindow.scan_available_until,
      });
    }

    if (scanWindow.current_status === "missed") {
      return res.status(409).json({
        status: "error",
        message: "Patrol missed",
        current_status: "missed",
        scan_enabled: false,
        scan_available_from: scanWindow.scan_available_from,
        scan_available_until: scanWindow.scan_available_until,
      });
    }

    const duplicateResult = await pool.query(
      `
      SELECT id
      FROM patrol_logs
      WHERE site_id = $1
        AND point_id = $2
        AND (
          ($4 = 'random' AND random_occurrence_id = $3)
          OR
          ($4 <> 'random' AND schedule_id = $3 AND schedule_type = $4 AND scheduled_at = $5::timestamp)
        )
      LIMIT 1
      `,
      [
        patrol.site_id,
        patrol.point_id,
        normalizedScheduleId,
        patrol.schedule_type,
        scanWindow.scheduled_at,
      ]
    );

    if (duplicateResult.rows.length > 0) {
      return res.status(409).json({
        status: "error",
        message: "This patrol has already been completed",
        patrol_log_id: duplicateResult.rows[0].id,
      });
    }

    const insertResult = await pool.query(
      `
      INSERT INTO patrol_logs (
        site_id,
        point_id,
        guard_id,
        session_id,
        qr_token,
        latitude,
        longitude,
        accuracy,
        patrol_time,
        scheduled_at,
        delay_minutes,
        completion_status,
        was_missed,
        schedule_id,
        schedule_type,
        random_occurrence_id,
        scan_available_from,
        scan_available_until
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,
        NOW(),
        $9,$10,
        CASE
          WHEN (NOW() AT TIME ZONE $16::text) > $9::timestamp + INTERVAL '${PATROL_TIMING.completedGraceMinutes} minutes'
            THEN 'completed_late'
          ELSE 'completed'
        END,
        false,
        $11,$12,$13,$14,$15
      )
      RETURNING *
      `,
      [
        patrol.site_id,
        patrol.point_id,
        guardId,
        sessionId,
        normalizedQrToken,
        latitude || null,
        longitude || null,
        accuracy || null,
        scanWindow.scheduled_at,
        scanWindow.delay_minutes,
        patrol.schedule_type === "random" ? null : normalizedScheduleId,
        patrol.schedule_type,
        patrol.schedule_type === "random" ? normalizedScheduleId : null,
        scanWindow.scan_available_from,
        scanWindow.scan_available_until,
        companyTimezone,
      ]
    );

    if (patrol.schedule_type === "manual") {
      await pool.query(
        `
        UPDATE patrol_schedules
        SET
          active = false,
          manual_status = 'completed'
        WHERE id = $1
          AND schedule_type = 'manual'
        `,
        [normalizedScheduleId]
      );
    }

    res.json({
      status: "ok",
      message: "Patrol completed successfully",
      patrol: insertResult.rows[0],
      checkpoint: {
        id: patrol.point_id,
        name: patrol.point_name,
      },
      scan_window: {
        scheduled_at: scanWindow.scheduled_at,
        scan_available_from: scanWindow.scan_available_from,
        scan_available_until: scanWindow.scan_available_until,
      },
    });
  } catch (err) {
    console.error("Patrol scan error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    if (
      err.code === "23505" &&
      ["patrol_logs_occurrence_unique_idx", "patrol_logs_random_occurrence_unique_idx"].includes(err.constraint)
    ) {
      return res.status(409).json({
        status: "error",
        message: "This patrol has already been completed",
      });
    }

    res.status(500).json({
      status: "error",
      message: "Failed to complete patrol scan",
      detail: "The request could not be completed.",
    });
  }
});

app.post(
  "/settings/sites/:siteId/patrol-points",
  requireAuth,
  async (req, res) => {
    try {
      const siteId = Number(req.params.siteId);
      const tenantBypass = false;

      const {
        point_name,
        point_description,
        expected_interval_minutes,
      } = req.body;

      const normalizedPointName =
        typeof point_name === "string" ? point_name.trim() : "";

      const normalizedPointDescription =
        typeof point_description === "string"
          ? point_description.trim()
          : "";

      if (!Number.isInteger(siteId) || siteId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Invalid site ID",
        });
      }

      if (!normalizedPointName) {
        return res.status(400).json({
          status: "error",
          message: "point_name is required",
        });
      }

      let normalizedInterval = null;

      if (
        expected_interval_minutes !== undefined &&
        expected_interval_minutes !== null &&
        expected_interval_minutes !== ""
      ) {
        normalizedInterval = Number(expected_interval_minutes);

        if (
          !Number.isInteger(normalizedInterval) ||
          normalizedInterval <= 0
        ) {
          return res.status(400).json({
            status: "error",
            message:
              "expected_interval_minutes must be a positive integer",
          });
        }
      }

      const siteResult = await pool.query(
        `
        SELECT id
        FROM sites
        WHERE id = $1
          AND (
            $2::boolean IS FALSE
            AND company_id = $3
          )
        `,
        [
          siteId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (siteResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      const result = await pool.query(
        `
        INSERT INTO patrol_points (
          site_id,
          point_name,
          point_description,
          expected_interval_minutes,
          active,
          created_at
        )
        VALUES ($1,$2,$3,$4,true,NOW())
        RETURNING *
        `,
        [
          siteId,
          normalizedPointName,
          normalizedPointDescription || null,
          normalizedInterval,
        ]
      );

      return res.status(201).json({
        status: "ok",
        point: result.rows[0],
      });
    } catch (err) {
      console.error("Create patrol point error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to create patrol point",
      });
    }
  }
);

app.put(
  "/settings/patrol-points/:id/deactivate",
  requireAuth,
  async (req, res) => {
    try {
      const pointId = Number(req.params.id);
      const tenantBypass = false;

      if (!Number.isInteger(pointId) || pointId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Invalid patrol point ID",
        });
      }

      const result = await pool.query(
        `
        UPDATE patrol_points pp
        SET active = false
        FROM sites s
        WHERE pp.id = $1
          AND s.id = pp.site_id
          AND (
            $2::boolean IS FALSE
            AND s.company_id = $3
          )
        RETURNING pp.*
        `,
        [
          pointId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Patrol point not found",
        });
      }

      return res.json({
        status: "ok",
        point: result.rows[0],
      });
    } catch (err) {
      console.error("Deactivate patrol point error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to deactivate patrol point",
      });
    }
  }
);

app.post(
  "/settings/patrol-points/:id/generate-qr",
  requireAuth,
  async (req, res) => {
    try {
      const pointId = Number(req.params.id);
      const tenantBypass = false;

      if (!Number.isInteger(pointId) || pointId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Invalid patrol point ID",
        });
      }

      const qrToken = crypto.randomUUID();

      const result = await pool.query(
        `
        UPDATE patrol_points pp
        SET qr_token = $1
        FROM sites s
        WHERE pp.id = $2
          AND s.id = pp.site_id
          AND (
            $3::boolean IS FALSE
            AND s.company_id = $4
          )
        RETURNING pp.*
        `,
        [
          qrToken,
          pointId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Patrol point not found",
        });
      }

      return res.json({
        status: "ok",
        point: result.rows[0],
      });
    } catch (err) {
      console.error("Generate QR error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to generate QR token",
      });
    }
  }
);

app.put(
  "/settings/patrol-points/:id/schedule",
  requireAuth,
  async (req, res) => {
    try {
      const pointId = Number(req.params.id);
      const tenantBypass = false;

      const normalizedInterval = Number(
        req.body.expected_interval_minutes
      );

      if (!Number.isInteger(pointId) || pointId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Invalid patrol point ID",
        });
      }

      if (
        !Number.isInteger(normalizedInterval) ||
        normalizedInterval <= 0
      ) {
        return res.status(400).json({
          status: "error",
          message:
            "expected_interval_minutes must be a positive integer",
        });
      }

      const result = await pool.query(
        `
        UPDATE patrol_points pp
        SET expected_interval_minutes = $1
        FROM sites s
        WHERE pp.id = $2
          AND s.id = pp.site_id
          AND (
            $3::boolean IS FALSE
            AND s.company_id = $4
          )
        RETURNING pp.*
        `,
        [
          normalizedInterval,
          pointId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Patrol point not found",
        });
      }

      return res.json({
        status: "ok",
        point: result.rows[0],
      });
    } catch (err) {
      console.error("Update patrol schedule error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to update patrol schedule",
      });
    }
  }
);

app.post(
  "/settings/sites/:siteId/patrol-schedules/manual",
  requireAuth,
  async (req, res) => {
    try {
      const siteId = Number(req.params.siteId);
      const tenantBypass = false;

      const {
        scheduled_date,
        scheduled_time,
        reminder_minutes_before = 5,
      } = req.body;

      if (!Number.isInteger(siteId) || siteId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Invalid site ID",
        });
      }

      if (!scheduled_date || !scheduled_time) {
        return res.status(400).json({
          status: "error",
          message: "scheduled_date and scheduled_time are required",
        });
      }

      if (!/^\d{4}-\d{2}-\d{2}$/.test(scheduled_date)) {
        return res.status(400).json({
          status: "error",
          message: "scheduled_date must be in YYYY-MM-DD format",
        });
      }

      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(scheduled_time)) {
        return res.status(400).json({
          status: "error",
          message: "scheduled_time must be in HH:mm format",
        });
      }

      const normalizedReminder = Number(reminder_minutes_before);

      if (
        !Number.isInteger(normalizedReminder) ||
        normalizedReminder < 0
      ) {
        return res.status(400).json({
          status: "error",
          message:
            "reminder_minutes_before must be a non-negative integer",
        });
      }

      const siteResult = await pool.query(
        `
        SELECT id
        FROM sites
        WHERE id = $1
          AND (
            $2::boolean IS FALSE
            AND company_id = $3
          )
        `,
        [
          siteId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (siteResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      const pointsResult = await pool.query(
        `
        SELECT id
        FROM patrol_points
        WHERE site_id = $1
          AND active = true
        ORDER BY id ASC
        `,
        [siteId]
      );

      if (pointsResult.rows.length === 0) {
        return res.status(400).json({
          status: "error",
          message: "No active patrol points found for this site",
        });
      }

      const inserted = [];

      for (const point of pointsResult.rows) {
        const result = await pool.query(
          `
          INSERT INTO patrol_schedules (
            site_id,
            patrol_point_id,
            schedule_type,
            scheduled_date,
            scheduled_time,
            reminder_minutes_before,
            active,
            created_at,
            created_by_admin_id,
            created_by_username,
            created_by_role,
            manual_status
          )
          VALUES ($1,$2,'manual',$3,$4,$5,true,NOW(),$6,$7,$8,'pending')
          RETURNING *
          `,
          [
            siteId,
            point.id,
            scheduled_date,
            scheduled_time,
            normalizedReminder,
            req.auth.user_id,
            req.auth.username,
            req.auth.role,
          ]
        );

        inserted.push(result.rows[0]);
      }

      return res.status(201).json({
        status: "ok",
        message: "Manual patrol schedule added",
        schedules: inserted,
      });
    } catch (err) {
      console.error("Manual patrol schedule error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to add manual patrol schedule",
      });
    }
  }
);

app.post(
  "/settings/sites/:siteId/patrol-schedules/recurring",
  requireAuth,
  async (req, res) => {
    const client = await pool.connect();

    try {
      const siteId = Number(req.params.siteId);
      const tenantBypass = false;

      const {
        interval_hours,
        start_time,
        reminder_minutes_before = 5,
        schedule_scope = "24_7",
      } = req.body;

      if (!Number.isInteger(siteId) || siteId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Invalid site ID",
        });
      }

      const normalizedIntervalHours = Number(interval_hours);

      if (
        !Number.isInteger(normalizedIntervalHours) ||
        normalizedIntervalHours <= 0
      ) {
        return res.status(400).json({
          status: "error",
          message: "interval_hours must be a positive integer",
        });
      }

      if (
        typeof start_time !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(start_time)
      ) {
        return res.status(400).json({
          status: "error",
          message: "start_time must be in HH:mm format",
        });
      }

      const normalizedReminder = Number(reminder_minutes_before);

      if (
        !Number.isInteger(normalizedReminder) ||
        normalizedReminder < 0
      ) {
        return res.status(400).json({
          status: "error",
          message:
            "reminder_minutes_before must be a non-negative integer",
        });
      }

      if (!["24_7", "custom"].includes(schedule_scope)) {
        return res.status(400).json({
          status: "error",
          message: "Invalid schedule_scope",
        });
      }

      const siteResult = await client.query(
        `
        SELECT id
        FROM sites
        WHERE id = $1
          AND (
            $2::boolean IS FALSE
            AND company_id = $3
          )
        `,
        [
          siteId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (siteResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      const pointsResult = await client.query(
        `
        SELECT id
        FROM patrol_points
        WHERE site_id = $1
          AND active = true
        ORDER BY id ASC
        `,
        [siteId]
      );

      if (pointsResult.rows.length === 0) {
        return res.status(400).json({
          status: "error",
          message: "No active patrol points found for this site",
        });
      }

      const intervalMinutes = normalizedIntervalHours * 60;

      await client.query("BEGIN");

      const updatePointsResult = await client.query(
        `
        UPDATE patrol_points
        SET expected_interval_minutes = $1
        WHERE site_id = $2
          AND active = true
        RETURNING
          id,
          point_name,
          expected_interval_minutes
        `,
        [
          intervalMinutes,
          siteId,
        ]
      );

      await client.query(
        `
        UPDATE patrol_schedules
        SET active = false
        WHERE site_id = $1
          AND schedule_type = 'recurring'
        `,
        [siteId]
      );

      const inserted = [];

      for (const point of pointsResult.rows) {
        const result = await client.query(
          `
          INSERT INTO patrol_schedules (
            site_id,
            patrol_point_id,
            schedule_type,
            interval_hours,
            start_time,
            reminder_minutes_before,
            active,
            created_at,
            created_by_admin_id,
            created_by_username,
            created_by_role
          )
          VALUES (
            $1,
            $2,
            'recurring',
            $3,
            $4,
            $5,
            true,
            NOW(),
            $6,
            $7,
            $8
          )
          RETURNING *
          `,
          [
            siteId,
            point.id,
            normalizedIntervalHours,
            start_time,
            normalizedReminder,
            req.auth.user_id,
            req.auth.username,
            req.auth.role,
          ]
        );

        inserted.push(result.rows[0]);
      }

      await client.query("COMMIT");

      return res.status(201).json({
        status: "ok",
        message: "Recurring patrol schedule saved for site",
        interval_minutes: intervalMinutes,
        schedule_scope,
        updated_points_count: updatePointsResult.rowCount,
        updated_points: updatePointsResult.rows,
        schedules: inserted,
      });
    } catch (err) {
      await client.query("ROLLBACK");

      console.error("Recurring patrol schedule error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to save recurring patrol schedule",
      });
    } finally {
      client.release();
    }
  }
);

app.get(
  "/settings/sites/:siteId/patrol-schedules",
  requireAuth,
  async (req, res) => {
    try {
      const { siteId } = req.params;

      const tenantBypass = false;

      const siteResult = await pool.query(
        `
        SELECT id
        FROM sites
        WHERE id = $1
          AND ($2::boolean IS FALSE AND company_id = $3)
        `,
        [siteId, tenantBypass, req.auth.effective_company_id]
      );

      if (siteResult.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Site not found",
        });
      }

      const result = await pool.query(
        `
        SELECT
          ps.id,
          ps.site_id,
          ps.patrol_point_id,
          pp.point_name,
          ps.schedule_type,
          ps.interval_hours,
          ps.start_time,
          ps.end_time,
          ps.scheduled_date,
          ps.scheduled_time,
          ps.reminder_minutes_before,
          ps.active,
          ps.created_at,
          ps.created_by_admin_id,
          ps.created_by_username,
          ps.created_by_role,
          ps.manual_status,
          ps.cancelled_at,
          ps.cancelled_by_username,
          ps.cancel_reason
        FROM patrol_schedules ps
        LEFT JOIN patrol_points pp
  ON pp.id = ps.patrol_point_id
 AND pp.site_id = ps.site_id
        WHERE ps.site_id = $1
        ORDER BY
          ps.active DESC,
          ps.created_at DESC,
          ps.id DESC
        `,
        [siteId]
      );

      return res.json({
        status: "ok",
        schedules: result.rows,
      });
    } catch (err) {
      console.error("Get patrol schedules error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to load patrol schedules",
        detail: "The request could not be completed.",
      });
    }
  }
);

app.get("/patrols/sites", requireAuth, async (req, res) => {
  try {
    const tenantBypass = false;

    const result = await pool.query(`
      WITH site_summary AS (
        SELECT
          s.id AS site_id,
          s.site_code,
          s.name AS site_name,
          s.location AS site_location,
          s.status AS site_status,

          COUNT(DISTINCT pp.id) FILTER (WHERE pp.active = true)::int AS active_points,

          COUNT(DISTINCT pp.id) FILTER (
            WHERE pp.qr_token IS NOT NULL
              AND pp.active = true
          )::int AS generated_qrs

        FROM sites s

        LEFT JOIN patrol_points pp
          ON pp.site_id = s.id

        WHERE s.status <> 'archived' AND s.company_id = $2
        GROUP BY
          s.id,
          s.site_code,
          s.name,
          s.location,
          s.status
      ),

            last_patrol_details AS (
        SELECT DISTINCT ON (pl.site_id)
          pl.site_id,
          pl.id AS last_patrol_id,
          pl.patrol_time AS last_patrol,
          pp.point_name AS last_patrol_point,
          g.full_name AS last_patrol_guard,
          pl.accuracy AS last_patrol_accuracy,
pl.latitude AS last_patrol_latitude,
pl.longitude AS last_patrol_longitude
        FROM patrol_logs pl
        JOIN site_summary summary ON summary.site_id = pl.site_id

        LEFT JOIN patrol_points pp
          ON pp.id = pl.point_id

        LEFT JOIN guards g
          ON g.id = pl.guard_id

        WHERE pl.patrol_time IS NOT NULL
        ORDER BY pl.site_id, pl.patrol_time DESC, pl.id DESC
      ),

      recurring_next AS (
  SELECT
    ps.site_id,
    ps.patrol_point_id AS point_id,
    pp.point_name,
    'recurring' AS schedule_type,
    COALESCE(c.timezone, 'Europe/Athens') AS timezone,
    gs.expected_slot AS scheduled_at
  FROM patrol_schedules ps

  LEFT JOIN patrol_points pp
    ON pp.id = ps.patrol_point_id
  INNER JOIN sites schedule_site ON schedule_site.id = ps.site_id
  INNER JOIN companies c ON c.id = schedule_site.company_id

  CROSS JOIN LATERAL (
  SELECT
    (
      (ps.created_at AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))::date
      + ps.start_time
    ) AS anchor_time,

    (NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))::date AS day_start,

    (
      (NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))::date
      + INTERVAL '1 day'
    ) AS day_end
) w

CROSS JOIN LATERAL generate_series(
  w.anchor_time,
  w.anchor_time + INTERVAL '365 days',
  (ps.interval_hours || ' hours')::interval
) AS gs(expected_slot)

  WHERE ps.schedule_type = 'recurring'
    AND ps.active = true
    AND schedule_site.status <> 'archived' AND schedule_site.company_id=$2
    AND pp.active = true
    AND ps.start_time IS NOT NULL
    AND ps.interval_hours IS NOT NULL
    AND is_company_operational_at(
      c.id,
      gs.expected_slot,
      COALESCE(c.timezone, 'Europe/Athens')
    )
    AND gs.expected_slot >= w.day_start
AND gs.expected_slot < w.day_end
),

      manual_next AS (
        SELECT
          ps.site_id,
          ps.patrol_point_id AS point_id,
          pp.point_name,
          'manual' AS schedule_type,
          COALESCE(c.timezone, 'Europe/Athens') AS timezone,
          (ps.scheduled_date::timestamp + ps.scheduled_time) AS scheduled_at
        FROM patrol_schedules ps

        LEFT JOIN patrol_points pp
          ON pp.id = ps.patrol_point_id
        INNER JOIN sites schedule_site ON schedule_site.id = ps.site_id
        INNER JOIN companies c ON c.id = schedule_site.company_id

        WHERE ps.schedule_type = 'manual'
          AND is_company_operational_at(
            c.id,
            ps.scheduled_date + ps.scheduled_time,
            COALESCE(c.timezone, 'Europe/Athens')
          )
  AND ps.active = true
    AND schedule_site.status <> 'archived' AND schedule_site.company_id=$2
  AND ps.scheduled_date =
      (NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))::date
      ),

      random_next AS (
        SELECT
          rpo.site_id,
          rpo.patrol_point_id AS point_id,
          pp.point_name,
          'random' AS schedule_type,
          rpd.timezone,
          rpo.scheduled_at
        FROM random_patrol_occurrences rpo
        INNER JOIN random_patrol_days rpd ON rpd.id = rpo.random_patrol_day_id
        INNER JOIN patrol_points pp ON pp.id = rpo.patrol_point_id AND pp.active = TRUE
        WHERE EXISTS(SELECT 1 FROM sites rs WHERE rs.id=rpo.site_id AND rs.company_id=$2 AND rs.status <> 'archived')
          AND rpd.local_date = (NOW() AT TIME ZONE rpd.timezone)::date
          AND is_company_operational_at(
            rpo.company_id,
            rpo.scheduled_at,
            rpd.timezone
          )
          AND NOT EXISTS (
            SELECT 1 FROM patrol_logs pl WHERE pl.random_occurrence_id = rpo.id
          )
      ),

      upcoming AS (
        SELECT * FROM recurring_next
        WHERE scheduled_at IS NOT NULL

        UNION ALL

        SELECT * FROM manual_next
        WHERE scheduled_at IS NOT NULL

        UNION ALL

        SELECT * FROM random_next
        WHERE scheduled_at IS NOT NULL
      ),

      site_next AS (
  SELECT DISTINCT ON (site_id)
    site_id,
    point_id AS next_patrol_point_id,
    point_name AS next_patrol_point,
    schedule_type AS next_patrol_type,
    timezone AS next_timezone,
    scheduled_at AS next_patrol
  FROM upcoming
  WHERE
  scheduled_at >= (NOW() AT TIME ZONE timezone)
  ORDER BY site_id, scheduled_at ASC
),

      upcoming_json AS (
  SELECT
    u.site_id,
    json_agg(
      json_build_object(
        'point_id', u.point_id,
        'point_name', u.point_name,
        'schedule_type', u.schedule_type,
        'scheduled_at',
          to_char(
            (u.scheduled_at AT TIME ZONE u.timezone) AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
          ),
        'status',
  CASE
  WHEN u.scheduled_at + INTERVAL '2 hours' <= (NOW() AT TIME ZONE u.timezone)
    THEN 'missed'

  WHEN u.scheduled_at < (NOW() AT TIME ZONE u.timezone)
    THEN 'overdue'

  WHEN u.scheduled_at <= (NOW() AT TIME ZONE u.timezone) + INTERVAL '5 minutes'
    THEN 'due_soon'

  ELSE 'scheduled'
END,
        'assigned_guard', gs_guard.full_name,
        'guard_session_login', gs.login_time,
        'shift_label', '24/7 Coverage'
      )
      ORDER BY u.scheduled_at ASC
    ) AS upcoming_patrols
  FROM (
    SELECT *
    FROM upcoming
    ORDER BY scheduled_at ASC
  ) u

  LEFT JOIN LATERAL (
    SELECT
      gs.guard_id,
      gs.login_time
    FROM guard_sessions gs
    WHERE gs.site_id = u.site_id
      AND gs.login_time <= u.scheduled_at
      AND (
        gs.logout_time IS NULL
        OR gs.logout_time >= u.scheduled_at
      )
        AND EXISTS (
  SELECT 1
  FROM guards operational_guard
  WHERE operational_guard.id = gs.guard_id
    AND operational_guard.access_mode = 'standard'
)
    ORDER BY gs.login_time DESC
    LIMIT 1
  ) gs ON true

  LEFT JOIN guards gs_guard
    ON gs_guard.id = gs.guard_id

  GROUP BY u.site_id
)

            SELECT
        ss.*,
        lpd.last_patrol_id,
        lpd.last_patrol,
        lpd.last_patrol_point,
        lpd.last_patrol_guard,
        lpd.last_patrol_accuracy,
        lpd.last_patrol_latitude,
        lpd.last_patrol_longitude,
        CASE
  WHEN sn.next_patrol IS NULL THEN NULL
  ELSE to_char(
    (sn.next_patrol AT TIME ZONE sn.next_timezone) AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  )
END AS next_patrol,
sn.next_patrol_point_id,
sn.next_patrol_point,
sn.next_patrol_type,

        CASE
  WHEN sn.next_patrol IS NULL THEN 'not_scheduled'
  WHEN sn.next_patrol + INTERVAL '2 hours' <= (NOW() AT TIME ZONE sn.next_timezone) THEN 'missed'
WHEN sn.next_patrol < (NOW() AT TIME ZONE sn.next_timezone) THEN 'overdue'
WHEN sn.next_patrol <= (NOW() AT TIME ZONE sn.next_timezone) + INTERVAL '5 minutes' THEN 'due_soon'
  ELSE 'scheduled'
END AS patrol_status,

        COALESCE(uj.upcoming_patrols, '[]'::json) AS upcoming_patrols

            FROM site_summary ss

      LEFT JOIN last_patrol_details lpd
        ON lpd.site_id = ss.site_id

      LEFT JOIN site_next sn
        ON sn.site_id = ss.site_id

      LEFT JOIN upcoming_json uj
        ON uj.site_id = ss.site_id

      WHERE
  ss.active_points > 0
  AND ($1::boolean IS FALSE AND EXISTS (
    SELECT 1
    FROM sites s
    WHERE s.id = ss.site_id
      AND s.company_id = $2
  ))

            ORDER BY ss.site_id ASC
    `, [tenantBypass, req.auth.effective_company_id]);

    res.json({
      status: "ok",
      sites: result.rows,
      scan_location_enabled: patrolScanLocation.enabled,
      archived_history_sites: (await pool.query(`SELECT id AS site_id,site_code,name AS site_name,location AS site_location,status AS site_status
        FROM sites WHERE company_id=$1 AND status='archived' ORDER BY id`,[req.auth.effective_company_id])).rows,
    });
  } catch (err) {
    console.error("Patrol sites load error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "Failed to load patrol sites",
      detail: "The request could not be completed.",
    });
  }
});

app.get(
  "/patrols/sites/:siteId/details",
  requireAuth,
  async (req, res) => {
  const { siteId } = req.params;
  const tenantBypass = false;

const siteResult = await pool.query(
  `
  SELECT id
  FROM sites
  WHERE id = $1
    AND ($2::boolean IS FALSE AND company_id = $3)
  `,
  [siteId, tenantBypass, req.auth.effective_company_id]
);

if (siteResult.rows.length === 0) {
  return res.status(404).json({
    status: "error",
    message: "Site not found",
  });
}

  try {
    const siteResult = await pool.query(
      `
      SELECT
        id AS site_id,
        site_code,
        name AS site_name,
        location AS site_location,
        status AS site_status
      FROM sites
      WHERE id = $1
      `,
      [siteId]
    );

    const pointsResult = await pool.query(
      `
      SELECT
  id,
  point_name,
  (qr_token IS NOT NULL) AS qr_generated,
  active,
  created_at
FROM patrol_points
      WHERE site_id = $1
      ORDER BY id ASC
      `,
      [siteId]
    );

    res.json({
      status: "ok",
      site: siteResult.rows[0],
      points: pointsResult.rows,
    });
  } catch (err) {
    console.error("Patrol site details error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "Failed to load patrol site details",
      detail: "The request could not be completed.",
    });
  }
});

app.get("/patrol-points/:id/qr", requireAuth, async (req, res) => {
  const pointId = Number(req.params.id);
  const tenantBypass = false;

  if (!Number.isInteger(pointId) || pointId <= 0) {
    return res.status(400).json({
      status: "error",
      message: "Invalid patrol point ID",
    });
  }

  try {
    const result = await pool.query(
      `
      SELECT
        pp.id,
        pp.point_name,
        pp.qr_token,
        pp.active
      FROM patrol_points pp
      JOIN sites s
        ON s.id = pp.site_id
      WHERE pp.id = $1
        AND (
          $2::boolean IS FALSE
          AND s.company_id = $3
        )
      `,
      [pointId, tenantBypass, req.auth.effective_company_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "Patrol point not found",
      });
    }

    res.json({
      status: "ok",
      point: result.rows[0],
    });
  } catch (err) {
    console.error("Patrol QR load error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "Failed to load patrol QR",
      detail: "The request could not be completed.",
    });
  }
});

async function reverseGeocode(latitude, longitude) {
  try {
    const url =
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2` +
      `&lat=${latitude}` +
      `&lon=${longitude}` +
      `&zoom=19` +
      `&addressdetails=1` +
      `&accept-language=el`;

    const response = await fetch(url, {
  headers: {
    "User-Agent": "AegisLinkSecurityOperations/1.0",
    "Accept": "application/json",
    "Accept-Language": "el-GR,el;q=0.9,en;q=0.8"
  }
});

    if (!response.ok) {
      console.error("Reverse geocoding HTTP error:");
      return null;
    }

    const data = await response.json();

    const road =
      data.address?.road ||
      data.address?.pedestrian ||
      data.address?.footway ||
      data.address?.path ||
      "";

    const houseNumber = data.address?.house_number || "";

    const area =
      data.address?.suburb ||
      data.address?.neighbourhood ||
      data.address?.quarter ||
      data.address?.village ||
      data.address?.town ||
      data.address?.city ||
      data.address?.municipality ||
      "";

    const streetWithNumber = [road, houseNumber].filter(Boolean).join(" ");
    const shortAddress = [streetWithNumber, area].filter(Boolean).join(", ");

    if (shortAddress) {
      return shortAddress;
    }

    if (data.display_name) {
      return data.display_name;
    }

    return null;
  } catch (err) {
    console.error("REVERSE_GEOCODING_FAILED");
    return null;
  }
}

app.post("/guard/location", requireGuardAuth, async (req, res) => {
  // Operational GPS payloads must not be logged.
  try {
    const {
  latitude,
  longitude,
  accuracy,
  speed,
  battery
} = req.body;

const { guard_id, session_id } = req.guard;

    const coordinates = parseGuardCoordinates(latitude, longitude);

    if (
      !guard_id
      || !session_id
      || !coordinates
    ) {
  return res.status(400).json({
    status: "error",
    message: "guard_id, session_id, latitude and longitude are required"
  });
}

const { latitude: parsedLatitude, longitude: parsedLongitude } = coordinates;

const previousLocationResult = await pool.query(
  `
  SELECT
    last_latitude,
    last_longitude,
    last_location_accuracy,
    last_location_address,
    last_geocoded_latitude,
    last_geocoded_longitude,
    last_reverse_geocode_at
  FROM guard_sessions
  WHERE guard_id = $1
    AND id = $2
    AND logout_time IS NULL
  LIMIT 1
  `,
  [guard_id, session_id]
);

const previousLocation = previousLocationResult.rows[0] || {};
let locationAddress = null;
const needsReverseGeocoding = shouldReverseGeocodeLocation({
  previousLatitude: previousLocation.last_geocoded_latitude,
  previousLongitude: previousLocation.last_geocoded_longitude,
  previousAccuracy: previousLocation.last_location_accuracy,
  previousAddress: previousLocation.last_location_address,
  previousGeocodedAt: previousLocation.last_reverse_geocode_at,
  latitude: parsedLatitude,
  longitude: parsedLongitude,
  accuracy,
});

if (needsReverseGeocoding) {
  try {
    locationAddress = await reverseGeocode(parsedLatitude, parsedLongitude);
  } catch (geoErr) {
    console.error("Reverse geocoding skipped:", {code: /^[0-9A-Z]{5}$/.test(geoErr?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(geoErr?.code) ? geoErr.code : 'INTERNAL'});
    locationAddress = null;
  }
}

    await pool.query(GUARD_LOCATION_UPDATE_SQL, [
    parsedLatitude,
    parsedLongitude,
    accuracy !== null && accuracy !== undefined ? Math.round(Number(accuracy)) : null,
    speed || null,
    battery || null,
    locationAddress || null,
    guard_id,
    session_id,
    needsReverseGeocoding
  ]);

    res.json({
      status: "ok",
      message: "Location updated"
    });
  } catch (err) {
    console.error("Guard location update failed:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
  status: "error",
  message: "Location update failed",
  detail: "The request could not be completed."
});
  }
});

app.get(
  "/guards/live-locations",
  requireAuth,
  async (req, res) => {
  try {
    const tenantBypass =
  false;
    const result = await pool.query(`
      SELECT
    gs.id AS session_id,
    g.id,
    g.full_name,
    g.site_id,
    s.name AS site_name,
    s.status AS site_status,
    gs.last_latitude,
    gs.last_longitude,
    gs.last_location_accuracy,
    gs.last_location_at,
    gs.last_battery_level,
    gs.last_location_address
  FROM guard_sessions gs
  JOIN guards g
    ON g.id = gs.guard_id
  LEFT JOIN sites s
    ON s.id = g.site_id
  WHERE
  gs.logout_time IS NULL
  AND g.access_mode = 'standard'
  AND gs.site_id = s.id
  AND (
    $1::boolean IS FALSE
    AND s.company_id = $2
    AND s.status = 'active'
  )
  ORDER BY g.full_name ASC
  `,
  [
    tenantBypass,
    req.auth.effective_company_id,
  ]
);

    res.json({
      status: "ok",
      locations: result.rows
    });
  } catch (err) {
    console.error("Live locations failed:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "Failed to load live locations"
    });
  }
});

// ----------------------------------------------------------
// START SERVER
// ----------------------------------------------------------
const PORT = process.env.PORT || 5000;

function resolveShiftLabel(site, scheduledAtValue) {
  try {
    const shiftRules = site?.shift_rules;

    if (!shiftRules || !Array.isArray(shiftRules.shifts)) {
      return "Shift rules not configured";
    }

    let currentHour;
let currentMinute;

if (
  typeof scheduledAtValue === "string" &&
  !scheduledAtValue.endsWith("Z")
) {
  const timePart = scheduledAtValue.split("T")[1];
  [currentHour, currentMinute] = timePart
    .split(":")
    .slice(0, 2)
    .map(Number);
} else {
  const scheduledAt = new Date(scheduledAtValue);

  const athensTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Athens",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(scheduledAt);

  [currentHour, currentMinute] = athensTime.split(":").map(Number);
}
    const currentMinutes = currentHour * 60 + currentMinute;

    const matchedShift = shiftRules.shifts.find((shift) => {
      if (!shift.start || !shift.end) return false;

      const [startHour, startMinute] = shift.start.split(":").map(Number);
      const [endHour, endMinute] = shift.end.split(":").map(Number);

      const startMinutes = startHour * 60 + startMinute;
      const endMinutes = endHour * 60 + endMinute;

      if (startMinutes < endMinutes) {
        return currentMinutes >= startMinutes && currentMinutes < endMinutes;
      }

      return currentMinutes >= startMinutes || currentMinutes < endMinutes;
    });

    if (!matchedShift) {
      return "Shift not matched";
    }

    return `${matchedShift.start} - ${matchedShift.end}`;
  } catch (err) {
    console.error("Shift resolution error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
    return "Shift resolution failed";
  }
}

app.get("/patrols/missed-history", requireAuth, async (req, res) => {
  try {
    const { site_id, point_id, from, to, type = "all" } = req.query;

    const tenantBypass = false;

    const result = await pool.query(
      `
      WITH recurring_missed AS (
  SELECT
    CONCAT(
      'recurring-missed-',
      ps.id,
      '-',
      EXTRACT(EPOCH FROM gs.expected_slot)
    ) AS id,

    ps.site_id,
    s.name AS site_name,
    s.location AS site_location,

    ps.patrol_point_id AS point_id,
    pp.point_name,

    gs.expected_slot AS scheduled_at,

    'recurring' AS schedule_type,
    'missed' AS status,
    shift_owner.guard_name,
    shift_owner.guard_session_id,
    shift_owner.scheduled_shift_start,
    shift_owner.scheduled_shift_end,
    CASE
      WHEN shift_owner.scheduled_shift_end IS NOT NULL
        AND shift_owner.scheduled_shift_end
          < gs.expected_slot + INTERVAL '2 hours'
        THEN 'shift_end'
      ELSE NULL::text
    END AS missed_reason

  FROM patrol_schedules ps

  INNER JOIN patrol_points pp
    ON pp.id = ps.patrol_point_id
    AND pp.active = true

  INNER JOIN sites s
    ON s.id = ps.site_id

  INNER JOIN companies c
    ON c.id = s.company_id

  CROSS JOIN LATERAL (
    SELECT
      (
        (
          ps.created_at AT TIME ZONE
            COALESCE(c.timezone, 'Europe/Athens')
        )::date
        + ps.start_time
      ) AS anchor_time
  ) anchor

  CROSS JOIN LATERAL generate_series(
    anchor.anchor_time,
    NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'),
    (ps.interval_hours || ' hours')::interval
  ) AS gs(expected_slot)

  LEFT JOIN LATERAL (
    SELECT
      guard_session.id AS guard_session_id,
      guard_session.scheduled_shift_start,
      guard_session.scheduled_shift_end,
      guard.full_name AS guard_name
    FROM guard_sessions guard_session
    INNER JOIN guards guard
      ON guard.id = guard_session.guard_id
      AND guard.access_mode = 'standard'
    WHERE guard_session.site_id = ps.site_id
      AND guard_session.scheduled_shift_start IS NOT NULL
      AND guard_session.scheduled_shift_end IS NOT NULL
      AND guard_session.scheduled_shift_end
        > guard_session.scheduled_shift_start
      AND gs.expected_slot >= guard_session.scheduled_shift_start
      AND gs.expected_slot < guard_session.scheduled_shift_end
    ORDER BY guard_session.login_time DESC, guard_session.id DESC
    LIMIT 1
  ) shift_owner ON true

  WHERE ps.schedule_type = 'recurring'
    AND ps.active = true
    AND ps.start_time IS NOT NULL
    AND ps.interval_hours IS NOT NULL
    AND is_company_operational_at(
      c.id,
      gs.expected_slot,
      COALESCE(c.timezone, 'Europe/Athens')
    )

    AND CASE
      WHEN shift_owner.scheduled_shift_end IS NOT NULL
        THEN LEAST(
          gs.expected_slot + INTERVAL '2 hours',
          shift_owner.scheduled_shift_end
        )
      ELSE gs.expected_slot + INTERVAL '2 hours'
    END <= (NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens'))

    AND NOT EXISTS (
      SELECT 1
      FROM patrol_logs pl
      WHERE pl.schedule_id = ps.id
        AND COALESCE(pl.schedule_type, 'recurring') = 'recurring'
        AND pl.scheduled_at = gs.expected_slot
    )
),
      manual_missed AS (
        SELECT
          CONCAT('manual-missed-', ps.id) AS id,
          ps.site_id,
          s.name AS site_name,
          s.location AS site_location,
          ps.patrol_point_id AS point_id,
          pp.point_name,
          (ps.scheduled_date + ps.scheduled_time) AS scheduled_at,
          'manual' AS schedule_type,
          'missed' AS status,
          shift_owner.guard_name,
          shift_owner.guard_session_id,
          shift_owner.scheduled_shift_start,
          shift_owner.scheduled_shift_end,
          CASE
            WHEN shift_owner.scheduled_shift_end IS NOT NULL
              AND shift_owner.scheduled_shift_end
                < (ps.scheduled_date + ps.scheduled_time + INTERVAL '2 hours')
              THEN 'shift_end'
            ELSE NULL::text
          END AS missed_reason
        FROM patrol_schedules ps
        LEFT JOIN sites s
          ON s.id = ps.site_id

        LEFT JOIN companies c
          ON c.id = s.company_id
        LEFT JOIN patrol_points pp
          ON pp.id = ps.patrol_point_id
        LEFT JOIN LATERAL (
          SELECT
            guard_session.id AS guard_session_id,
            guard_session.scheduled_shift_start,
            guard_session.scheduled_shift_end,
            guard.full_name AS guard_name
          FROM guard_sessions guard_session
          INNER JOIN guards guard
            ON guard.id = guard_session.guard_id
            AND guard.access_mode = 'standard'
          WHERE guard_session.site_id = ps.site_id
            AND guard_session.scheduled_shift_start IS NOT NULL
            AND guard_session.scheduled_shift_end IS NOT NULL
            AND guard_session.scheduled_shift_end
              > guard_session.scheduled_shift_start
            AND (ps.scheduled_date + ps.scheduled_time)
              >= guard_session.scheduled_shift_start
            AND (ps.scheduled_date + ps.scheduled_time)
              < guard_session.scheduled_shift_end
          ORDER BY guard_session.login_time DESC, guard_session.id DESC
          LIMIT 1
        ) shift_owner ON true
        WHERE ps.schedule_type = 'manual'
          AND is_company_operational_at(
            c.id,
            ps.scheduled_date + ps.scheduled_time,
            COALESCE(c.timezone, 'Europe/Athens')
          )
          AND CASE
            WHEN shift_owner.scheduled_shift_end IS NOT NULL
              THEN LEAST(
                ps.scheduled_date + ps.scheduled_time + INTERVAL '2 hours',
                shift_owner.scheduled_shift_end
              )
            ELSE ps.scheduled_date + ps.scheduled_time + INTERVAL '2 hours'
          END <= (
            NOW() AT TIME ZONE COALESCE(c.timezone, 'Europe/Athens')
          )
          AND NOT EXISTS (
            SELECT 1
            FROM patrol_logs pl
            WHERE pl.schedule_id = ps.id
              AND COALESCE(pl.schedule_type, 'manual') = 'manual'
          )
      ),
      random_missed AS (
        SELECT
          CONCAT('random-missed-', rpo.id) AS id,
          rpo.site_id,
          s.name AS site_name,
          s.location AS site_location,
          rpo.patrol_point_id AS point_id,
          pp.point_name,
          rpo.scheduled_at,
          'random' AS schedule_type,
          'missed' AS status,
          shift_owner.guard_name,
          shift_owner.guard_session_id,
          shift_owner.scheduled_shift_start,
          shift_owner.scheduled_shift_end,
          CASE
            WHEN shift_owner.scheduled_shift_end IS NOT NULL
              AND shift_owner.scheduled_shift_end
                < rpo.scheduled_at + INTERVAL '2 hours'
              THEN 'shift_end'
            ELSE NULL::text
          END AS missed_reason
        FROM random_patrol_occurrences rpo
        INNER JOIN random_patrol_days rpd ON rpd.id = rpo.random_patrol_day_id
        INNER JOIN sites s ON s.id = rpo.site_id AND s.company_id = rpo.company_id
        INNER JOIN patrol_points pp ON pp.id = rpo.patrol_point_id
        LEFT JOIN LATERAL (
          SELECT
            guard_session.id AS guard_session_id,
            guard_session.scheduled_shift_start,
            guard_session.scheduled_shift_end,
            guard.full_name AS guard_name
          FROM guard_sessions guard_session
          INNER JOIN guards guard
            ON guard.id = guard_session.guard_id
            AND guard.access_mode = 'standard'
          WHERE guard_session.site_id = rpo.site_id
            AND guard_session.scheduled_shift_start IS NOT NULL
            AND guard_session.scheduled_shift_end IS NOT NULL
            AND guard_session.scheduled_shift_end
              > guard_session.scheduled_shift_start
            AND rpo.scheduled_at >= guard_session.scheduled_shift_start
            AND rpo.scheduled_at < guard_session.scheduled_shift_end
          ORDER BY guard_session.login_time DESC, guard_session.id DESC
          LIMIT 1
        ) shift_owner ON true
        WHERE CASE
          WHEN shift_owner.scheduled_shift_end IS NOT NULL
            THEN LEAST(
              rpo.scheduled_at + INTERVAL '2 hours',
              shift_owner.scheduled_shift_end
            )
          ELSE rpo.scheduled_at + INTERVAL '2 hours'
        END <= (NOW() AT TIME ZONE rpd.timezone)
          AND is_company_operational_at(
            rpo.company_id,
            rpo.scheduled_at,
            rpd.timezone
          )
          AND NOT EXISTS (
            SELECT 1 FROM patrol_logs pl WHERE pl.random_occurrence_id = rpo.id
          )
      ),
      combined AS (
        SELECT * FROM recurring_missed
        UNION ALL
        SELECT * FROM manual_missed
        UNION ALL
        SELECT * FROM random_missed
      )
      SELECT
  combined.*,
  to_char(
    combined.scheduled_at,
    'YYYY-MM-DD"T"HH24:MI:SS.MS'
  ) AS scheduled_at_display
FROM combined
            WHERE ($1::int IS NULL OR site_id = $1::int)
        AND ($2::int IS NULL OR point_id = $2::int)
        AND (
          $6::boolean IS FALSE
          AND EXISTS (
            SELECT 1
            FROM sites tenant_site
            WHERE tenant_site.id = combined.site_id
              AND tenant_site.company_id = $7
          )
        )
        AND (
  $3::date IS NULL
  OR (scheduled_at AT TIME ZONE 'Europe/Athens')::date >= $3::date
)
AND (
  $4::date IS NULL
  OR (scheduled_at AT TIME ZONE 'Europe/Athens')::date <= $4::date
)
        AND (
          $5::text = 'all'
          OR schedule_type = $5::text
        )
      ORDER BY combined.scheduled_at DESC
      LIMIT 300
      `,
      [
  site_id ? Number(site_id) : null,
  point_id ? Number(point_id) : null,
  from || null,
  to || null,
  type || "all",
  tenantBypass,
  req.auth.effective_company_id,
]
    );

    const siteIds = [
  ...new Set(result.rows.map((row) => row.site_id).filter(Boolean)),
];

let sitesById = {};

if (siteIds.length > 0) {
  const sitesResult = await pool.query(
    `
    SELECT
  id,
  coverage_type,
  shift_rules
FROM sites
WHERE id = ANY($1::int[])
  AND (
    $2::boolean IS FALSE
    AND company_id = $3
  )
    `,
    [
  siteIds,
  tenantBypass,
  req.auth.effective_company_id,
]
  );

  sitesById = sitesResult.rows.reduce((acc, site) => {
    acc[site.id] = site;
    return acc;
  }, {});
}

const historyWithCorrections = await attachCorrectionsToRows(
  pool,
  result.rows,
  (row) => row.id,
  () => "MISSED"
);

const historyWithShift = historyWithCorrections.map((row) => {
  const site = sitesById[row.site_id];

  return {
    ...row,
    shift_label: resolveShiftLabel(site, row.scheduled_at_display),
  };
});

console.log("FIRST 10 HISTORY ROWS:");
console.log("BACKEND_SERVER_JS_DIAG_010");

res.json({
  status: "ok",
  history: historyWithShift,
});
  } catch (err) {
    console.error("Missed patrol history load error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "Failed to load missed patrol history",
      detail: "The request could not be completed.",
    });
  }
});

app.get(
  "/patrols/missed-history/report/pdf",
  requireAuth,
  async (req, res) => {
  let browser;

  try {
    const { site_id, from, to, point_id, type = "all" } = req.query;
    const companyTimezone = await getCompanyTimezone(
  req.auth.effective_company_id
);

    const params = new URLSearchParams();

    if (site_id) params.append("site_id", site_id);
    if (from) params.append("from", from);
    if (to) params.append("to", to);
    if (point_id) params.append("point_id", point_id);
    if (type) params.append("type", type);

    const forwardedProtocol =
  req.get("x-forwarded-proto") || req.protocol;

const historyResponse = await fetch(
  `${forwardedProtocol}://${req.get("host")}/patrols/missed-history?${params.toString()}`,
  {
    headers: {
      Authorization: req.get("authorization"),
    },
  }
);

if (!historyResponse.ok) {
  return res.status(historyResponse.status).json({
    status: "error",
    message: "Failed to load missed patrol history",
  });
}

    const data = await historyResponse.json();

    if (data.status !== "ok") {
      return res.status(404).json({
        status: "error",
        message: "Missed patrol history not found",
      });
    }

    const history = data.history || [];
    console.log("PDF FIRST 10:");

    const totalMissed = history.length;
    const routineMissed = history.filter(
      (item) => item.schedule_type === "recurring"
    ).length;
    const manualMissed = history.filter(
      (item) => item.schedule_type === "manual"
    ).length;

    const siteName = history[0]?.site_name || "Selected Site";
    const siteLocation = history[0]?.site_location || "-";

    const reportId = `MISSED-PATROL-${site_id || "ALL"}-${Date.now()}`;

    const rowsHtml = history
      .map(
        (item) => `
          <tr>
            <td>${escapeHtml(
              formatReportTime(item.scheduled_at_display)
            )}</td>
            <td>${escapeHtml(item.site_name)}</td>
            <td>${escapeHtml(item.point_name)}</td>
            <td>${escapeHtml(
              item.schedule_type === "manual"
                ? "Manual Patrol"
                : item.schedule_type === "random"
                ? "Random Patrol"
                : "Routine Patrol"
            )}</td>
            <td>
  <strong>Guard:</strong> ${escapeHtml(item.guard_name || "-")}<br/>
  <strong>Shift:</strong> ${escapeHtml(item.shift_label || "-")}<br/>
  <strong>Session:</strong> ${escapeHtml(item.guard_session_id ? `#${item.guard_session_id}` : "-")}
</td>
<td>${escapeHtml(
  item.status === "missed"
    ? item.missed_reason === "shift_end"
      ? "Missed - Shift ended"
      : "Missed"
    : item.status
)}</td>
          </tr>
        `
      )
      .join("");

    const html = `
      <html>
        <head>
          <title>Missed Patrol History Report</title>
          <style>
            @page { margin: 16mm; }

            body {
              font-family: Arial, sans-serif;
              color: #111;
              margin: 0;
              padding: 28px 34px;
              box-sizing: border-box;
            }

            .report-header {
              display: flex;
              align-items: center;
              justify-content: space-between;
              border-bottom: 3px solid #111827;
              padding-bottom: 18px;
              margin-bottom: 28px;
            }

            .brand-title h1 {
              margin: 0;
              font-size: 28px;
              letter-spacing: 1px;
            }

            .brand-title p {
              margin: 4px 0 0;
              color: #555;
              font-size: 14px;
            }

            .report-meta {
              text-align: right;
              font-size: 13px;
              color: #444;
            }

            .summary-grid {
              display: grid;
              grid-template-columns: 1fr 1fr;
              gap: 10px 28px;
              margin-bottom: 28px;
            }

            .summary-item {
              border-bottom: 1px solid #eee;
              padding-bottom: 8px;
            }

            .label {
              display: block;
              font-size: 11px;
              text-transform: uppercase;
              color: #666;
              letter-spacing: .6px;
              margin-bottom: 3px;
            }

            .value {
              font-size: 15px;
              font-weight: 600;
            }

            h2 {
              margin-top: 30px;
              border-bottom: 1px solid #ddd;
              padding-bottom: 8px;
              font-size: 18px;
            }

            table {
              width: 100%;
              border-collapse: collapse;
              margin-top: 10px;
            }

            th {
              text-align: left;
              background: #111827;
              color: #fff;
              padding: 9px 8px;
              font-size: 12px;
            }

            td {
              border-bottom: 1px solid #eee;
              padding: 9px 8px;
              font-size: 13px;
              vertical-align: top;
            }

            .footer {
              margin-top: 36px;
              padding-top: 14px;
              border-top: 1px solid #ddd;
              font-size: 12px;
              color: #555;
              display: flex;
              justify-content: space-between;
            }
          </style>
        </head>

        <body>
          <div class="report-header">
            <div class="brand-title">
              <h1>AEGIS LINK</h1>
              <p>Security Operations Platform</p>
            </div>

            <div class="report-meta">
              <strong>Missed Patrol History Report</strong><br/>
              Report ID: ${escapeHtml(reportId)}<br/>
              Generated: ${escapeHtml(
                formatReportTime(
  new Date(),
  companyTimezone
)
              )}<br/>
              Generated By: System
            </div>
          </div>

          <div class="summary-grid">
            <div class="summary-item">
              <span class="label">Site</span>
              <span class="value">${escapeHtml(siteName)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Location</span>
              <span class="value">${escapeHtml(siteLocation)}</span>
            </div>

            <div class="summary-item">
              <span class="label">From Date</span>
              <span class="value">${escapeHtml(from || "-")}</span>
            </div>

            <div class="summary-item">
              <span class="label">To Date</span>
              <span class="value">${escapeHtml(to || "-")}</span>
            </div>

            <div class="summary-item">
              <span class="label">Patrol Type</span>
              <span class="value">${escapeHtml(
  type === "manual"
    ? "Manual Patrols"
    : type === "recurring"
    ? "Routine Patrols"
    : "All Patrols"
)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Total Missed</span>
              <span class="value">${escapeHtml(totalMissed)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Routine Missed</span>
              <span class="value">${escapeHtml(routineMissed)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Manual Missed</span>
              <span class="value">${escapeHtml(manualMissed)}</span>
            </div>
          </div>

          <h2>Missed Patrol Log</h2>

          <table>
            <thead>
              <tr>
                <th>Date / Time</th>
                <th>Site</th>
                <th>Patrol Point</th>
                <th>Type</th>
                <th>Guard / Shift</th>
<th>Status</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>

          <div class="footer">
            <span>Aegis Link Security Operations Platform</span>
            <span>Generated Automatically</span>
          </div>
        </body>
      </html>
    `;

    browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const page = await browser.newPage();

    await page.setContent(html, {
      waitUntil: "networkidle0",
    });

    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
    });

    await browser.close();

    res.setHeader("Content-Type", "application/pdf");
    const disposition = req.query.preview === "true" ? "inline" : "attachment";

res.setHeader(
  "Content-Disposition",
  `${disposition}; filename="${reportId}.pdf"`
);

    res.send(pdfBuffer);
  } catch (err) {
    if (browser) {
      await browser.close();
    }

    console.error("Missed patrol history PDF error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

        res.status(500).json({
      status: "error",
      message: "Failed to generate missed patrol PDF report",
      error: "The request could not be completed.",
    });
  }
});

app.put(
  "/patrols/manual/:scheduleId/cancel",
  requireAuth,
  async (req, res) => {
    try {
      const scheduleId = Number(req.params.scheduleId);
      const tenantBypass = false;

      const cancelReason =
        typeof req.body.cancel_reason === "string" &&
        req.body.cancel_reason.trim()
          ? req.body.cancel_reason.trim()
          : "Cancelled by admin";

      if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
        return res.status(400).json({
          status: "error",
          message: "Invalid schedule ID",
        });
      }

      const result = await pool.query(
        `
        UPDATE patrol_schedules ps
        SET
          active = false,
          manual_status = 'cancelled',
          cancelled_at = NOW(),
          cancelled_by_username = $1,
          cancel_reason = $2
        FROM sites s
        WHERE ps.id = $3
          AND ps.schedule_type = 'manual'
          AND ps.cancelled_at IS NULL
          AND s.id = ps.site_id
          AND (
            $4::boolean IS FALSE
            AND s.company_id = $5
          )
        RETURNING ps.*
        `,
        [
          req.auth.username,
          cancelReason,
          scheduleId,
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          status: "error",
          message: "Manual patrol not found or already cancelled",
        });
      }

      return res.json({
        status: "ok",
        message: "Manual patrol cancelled",
        manual_patrol: result.rows[0],
      });
    } catch (err) {
      console.error("Manual patrol cancel error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to cancel manual patrol",
      });
    }
  }
);

app.get(
  "/patrols/manual-history",
  requireAuth,
  async (req, res) => {
    try {
      const tenantBypass = false;

      const values = [
        tenantBypass,
        req.auth.effective_company_id,
      ];

      let whereClause = `
        WHERE ps.schedule_type = 'manual'
          AND is_company_operational_at(
            s.company_id,
            ps.scheduled_date::timestamp + ps.scheduled_time,
            COALESCE(c.timezone, 'Europe/Athens')
          )
          AND (
            $1::boolean IS FALSE
            AND s.company_id = $2
          )
      `;

      if (
        req.query.site_id !== undefined &&
        req.query.site_id !== null &&
        req.query.site_id !== ""
      ) {
        const siteId = Number(req.query.site_id);

        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({
            status: "error",
            message: "Invalid site ID",
          });
        }

        values.push(siteId);
        whereClause += ` AND ps.site_id = $${values.length}`;
      }

    const result = await pool.query(
      `
      WITH manual_items AS (
        SELECT
          ps.id,
          ps.site_id,
          s.name AS site_name,
          s.location AS site_location,
          COALESCE(c.timezone, 'Europe/Athens') AS company_timezone,

          ps.patrol_point_id,
          pp.point_name,

          ps.scheduled_date,
          ps.scheduled_time,
          (ps.scheduled_date::timestamp + ps.scheduled_time) AS scheduled_at,
          CASE
            WHEN shift_owner.scheduled_shift_end IS NOT NULL
              THEN LEAST(
                ps.scheduled_date::timestamp + ps.scheduled_time + INTERVAL '2 hours',
                shift_owner.scheduled_shift_end
              )
            ELSE ps.scheduled_date::timestamp + ps.scheduled_time + INTERVAL '2 hours'
          END AS missed_at,
          shift_owner.guard_session_id,
          shift_owner.scheduled_shift_start,
          shift_owner.scheduled_shift_end,
          CASE
            WHEN shift_owner.scheduled_shift_end IS NOT NULL
              AND shift_owner.scheduled_shift_end
                < ps.scheduled_date::timestamp + ps.scheduled_time + INTERVAL '2 hours'
              THEN 'shift_end'
            ELSE NULL::text
          END AS missed_reason,

          ps.reminder_minutes_before,
          ps.active,
          ps.created_at,

          ps.created_by_admin_id,
          ps.created_by_username,
          ps.created_by_role,

          ps.manual_status,
          ps.cancelled_at,
          ps.cancelled_by_username,
          ps.cancel_reason,

          matched_log.id AS patrol_log_id,
          matched_log.patrol_time,
          matched_log.guard_name,
          matched_log.delay_minutes,
          matched_log.completion_status

        FROM patrol_schedules ps

        LEFT JOIN sites s
          ON s.id = ps.site_id

        LEFT JOIN companies c
          ON c.id = s.company_id

        LEFT JOIN patrol_points pp
          ON pp.id = ps.patrol_point_id

        LEFT JOIN LATERAL (
          SELECT
            guard_session.id AS guard_session_id,
            guard_session.scheduled_shift_start,
            guard_session.scheduled_shift_end
          FROM guard_sessions guard_session
          INNER JOIN guards guard
            ON guard.id = guard_session.guard_id
            AND guard.access_mode = 'standard'
          WHERE guard_session.site_id = ps.site_id
            AND guard_session.scheduled_shift_start IS NOT NULL
            AND guard_session.scheduled_shift_end IS NOT NULL
            AND guard_session.scheduled_shift_end
              > guard_session.scheduled_shift_start
            AND (ps.scheduled_date::timestamp + ps.scheduled_time)
              >= guard_session.scheduled_shift_start
            AND (ps.scheduled_date::timestamp + ps.scheduled_time)
              < guard_session.scheduled_shift_end
          ORDER BY guard_session.login_time DESC, guard_session.id DESC
          LIMIT 1
        ) shift_owner ON true

        LEFT JOIN LATERAL (
          SELECT
            pl.id,
            pl.patrol_time,
            pl.completion_status,
            g.full_name AS guard_name,
            FLOOR(
              EXTRACT(
                EPOCH FROM (
                  pl.patrol_time -
                  (ps.scheduled_date::timestamp + ps.scheduled_time)
                )
              ) / 60
            )::int AS delay_minutes
          FROM patrol_logs pl
          LEFT JOIN guards g
            ON g.id = pl.guard_id
          WHERE pl.schedule_id = ps.id
            AND COALESCE(pl.schedule_type, 'manual') = 'manual'
          ORDER BY ABS(
            EXTRACT(
              EPOCH FROM (
                pl.patrol_time -
                (ps.scheduled_date::timestamp + ps.scheduled_time)
              )
            )
          ) ASC
          LIMIT 1
        ) matched_log ON true

        ${whereClause}
      )

      SELECT
        *,
        CASE
          WHEN cancelled_at IS NOT NULL
            THEN 'cancelled'

          WHEN patrol_log_id IS NOT NULL
            AND completion_status <> 'completed_late'
            THEN 'completed'

          WHEN patrol_log_id IS NOT NULL
            AND completion_status = 'completed_late'
            THEN 'completed_late'

          WHEN patrol_log_id IS NULL
            AND (NOW() AT TIME ZONE company_timezone)
              < missed_at
            THEN 'pending'

          WHEN patrol_log_id IS NULL
            AND (NOW() AT TIME ZONE company_timezone)
              >= missed_at
            THEN 'missed'

          ELSE 'pending'
        END AS computed_status

      FROM manual_items

      ORDER BY created_at DESC, id DESC
      LIMIT 100
      `,
      values
    );

    res.json({
      status: "ok",
      manual_history: result.rows,
    });
  } catch (err) {
    console.error("Manual patrol history load error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "Failed to load manual patrol history",
      detail: "The request could not be completed.",
    });
  }
});

app.get(
  "/patrols/history",
  requireAuth,
  async (req, res) => {
    try {
      const tenantBypass = false;

      const countResult = await pool.query(
        `
        SELECT
          pl.site_id,
          COUNT(*)::int AS total
        FROM patrol_logs pl
        INNER JOIN sites s
          ON s.id = pl.site_id
        INNER JOIN companies c
          ON c.id = s.company_id
        WHERE pl.patrol_time >= NOW() - INTERVAL '24 hours'
          AND is_company_operational_at(
            s.company_id,
            pl.scheduled_at,
            COALESCE(c.timezone, 'Europe/Athens')
          )
          AND (
            $1::boolean IS FALSE
            AND s.company_id = $2
          )
        GROUP BY pl.site_id
        `,
        [
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      const result = await pool.query(
        `
        SELECT
          pl.id,
          pl.site_id,
          pl.patrol_time,
          pl.scheduled_at,
          pl.delay_minutes,
          pl.completion_status,
          pl.was_missed,

          s.name AS site_name,

          pp.point_name,

          g.full_name AS guard_name,

          pl.latitude,
          pl.longitude,
          pl.accuracy

        FROM patrol_logs pl

        INNER JOIN sites s
          ON s.id = pl.site_id

        INNER JOIN companies c
          ON c.id = s.company_id

        LEFT JOIN patrol_points pp
          ON pp.id = pl.point_id
          AND pp.site_id = pl.site_id

        LEFT JOIN guards g
          ON g.id = pl.guard_id
          AND g.site_id = pl.site_id

        WHERE (
          $1::boolean IS FALSE
          AND s.company_id = $2
        )
          AND is_company_operational_at(
            s.company_id,
            pl.scheduled_at,
            COALESCE(c.timezone, 'Europe/Athens')
          )

        ORDER BY pl.patrol_time DESC
        LIMIT 50
        `,
        [
          tenantBypass,
          req.auth.effective_company_id,
        ]
      );

      return res.json({
        status: "ok",
        history: result.rows,
        completed_by_site: countResult.rows,
      });
    } catch (err) {
      console.error("Patrol history load error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message: "Failed to load patrol history",
        detail: "The request could not be completed.",
      });
    }
  }
);

app.get(
  "/patrols/completed-history",
  requireAuth,
  async (req, res) => {
    try {
      const {
        site_id,
        point_id,
        from,
        to,
        type = "all",
        status = "all",
      } = req.query;

      const tenantBypass = false;

      const parsedSiteId = site_id ? Number(site_id) : null;
      const parsedPointId = point_id ? Number(point_id) : null;

      if (
        parsedSiteId !== null &&
        (!Number.isInteger(parsedSiteId) || parsedSiteId <= 0)
      ) {
        return res.status(400).json({
          status: "error",
          message: "Invalid site_id",
        });
      }

      if (
        parsedPointId !== null &&
        (!Number.isInteger(parsedPointId) || parsedPointId <= 0)
      ) {
        return res.status(400).json({
          status: "error",
          message: "Invalid point_id",
        });
      }

      const result = await pool.query(
        `
        SELECT
          pl.id,
          pl.site_id,
          s.name AS site_name,
          s.location AS site_location,

          pl.point_id,
          pp.point_name,

          pl.guard_id,
          g.full_name AS guard_name,

          pl.patrol_time,
          pl.scheduled_at,
          pl.delay_minutes,
          pl.completion_status,
          pl.was_missed,
          COALESCE(pl.schedule_type, 'recurring') AS schedule_type,

          pl.latitude,
          pl.longitude,
          pl.accuracy

        FROM patrol_logs pl

        INNER JOIN sites s
          ON s.id = pl.site_id

        INNER JOIN companies c
          ON c.id = s.company_id

        LEFT JOIN patrol_points pp
          ON pp.id = pl.point_id
          AND pp.site_id = pl.site_id

        LEFT JOIN guards g
          ON g.id = pl.guard_id
          AND g.site_id = pl.site_id

        WHERE (
          $1::boolean IS FALSE
          AND s.company_id = $2
        )

          AND is_company_operational_at(
            s.company_id,
            pl.scheduled_at,
            COALESCE(c.timezone, 'Europe/Athens')
          )

          AND ($3::int IS NULL OR pl.site_id = $3::int)
          AND ($4::int IS NULL OR pl.point_id = $4::int)

          AND (
            $5::date IS NULL
            OR (pl.patrol_time AT TIME ZONE 'Europe/Athens')::date >= $5::date
          )

          AND (
            $6::date IS NULL
            OR (pl.patrol_time AT TIME ZONE 'Europe/Athens')::date <= $6::date
          )

          AND (
            $7::text = 'all'
            OR COALESCE(pl.schedule_type, 'recurring') = $7::text
          )

        ORDER BY pl.patrol_time DESC
        LIMIT 300
        `,
        [
          tenantBypass,
          req.auth.effective_company_id,
          parsedSiteId,
          parsedPointId,
          from || null,
          to || null,
          type || "all",
        ]
      );

      const siteIds = [
        ...new Set(
          result.rows
            .map((row) => row.site_id)
            .filter(Boolean)
        ),
      ];

      let sitesById = {};

      if (siteIds.length > 0) {
        const sitesResult = await pool.query(
          `
          SELECT
            id,
            coverage_type,
            shift_rules
          FROM sites
          WHERE id = ANY($1::int[])
            AND (
              $2::boolean IS FALSE
              AND company_id = $3
            )
          `,
          [
            siteIds,
            tenantBypass,
            req.auth.effective_company_id,
          ]
        );

        sitesById = sitesResult.rows.reduce((acc, site) => {
          acc[site.id] = site;
          return acc;
        }, {});
      }

      const historyWithCorrections = await attachCorrectionsToRows(
        pool,
        result.rows,
        (row) => `patrol-log-${row.id}`,
        (row) =>
          row.completion_status === "completed_late" ||
          Number(row.delay_minutes || 0) > 0
            ? "COMPLETED_LATE"
            : "COMPLETED"
      );

      const historyWithShift = historyWithCorrections.map((row) => {
        const site = sitesById[row.site_id];

        let displayStatus = "completed";

        if (
          row.completion_status === "completed_late" ||
          Number(row.delay_minutes || 0) > 0
        ) {
          displayStatus = "completed_late";
        }

        return {
          ...row,
          display_status: displayStatus,
          shift_label: resolveShiftLabel(
            site,
            row.patrol_time
          ),
        };
      });

      let filteredHistory = historyWithShift;

      if (status && status !== "all") {
        filteredHistory = historyWithShift.filter(
          (row) => row.display_status === status
        );
      }

      return res.json({
        status: "ok",
        history: filteredHistory,
      });
    } catch (err) {
      console.error("Completed patrol history load error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

      return res.status(500).json({
        status: "error",
        message:
          "Failed to load completed patrol history",
        detail: "The request could not be completed.",
      });
    }
  }
);

app.get(
  "/patrols/completed-history/report/pdf",
  requireAuth,
  async (req, res) => {
  let browser;

  try {
    const {
      site_id,
      from,
      to,
      point_id,
      type = "all",
      status = "all",
    } = req.query;

    const companyTimezone = await getCompanyTimezone(
  req.auth.effective_company_id
);

    const params = new URLSearchParams();

    if (site_id) params.append("site_id", site_id);
    if (from) params.append("from", from);
    if (to) params.append("to", to);
    if (point_id) params.append("point_id", point_id);
    if (type) params.append("type", type);
    if (status) params.append("status", status);

    const forwardedProtocol =
  req.get("x-forwarded-proto") || req.protocol;

const historyResponse = await fetch(
  `${forwardedProtocol}://${req.get("host")}/patrols/completed-history?${params.toString()}`,
  {
    headers: {
      Authorization: req.get("authorization"),
    },
  }
);

if (!historyResponse.ok) {
  return res.status(historyResponse.status).json({
    status: "error",
    message: "Failed to load completed patrol history",
  });
}

    const data = await historyResponse.json();

    if (data.status !== "ok") {
      return res.status(404).json({
        status: "error",
        message: "Completed patrol history not found",
      });
    }

    const history = data.history || [];

    const totalCompleted = history.length;
    const completedLate = history.filter(
      (item) => item.display_status === "completed_late"
    ).length;
    const completedOnTime = history.filter(
      (item) => item.display_status === "completed"
    ).length;

    const siteName = history[0]?.site_name || "Selected Site";
    const siteLocation = history[0]?.site_location || "-";

    const reportId = `COMPLETED-PATROL-${site_id || "ALL"}-${Date.now()}`;

    const formatStatus = (value) => {
      if (value === "completed_late") return "Completed Late";
      return "Completed";
    };

    const rowsHtml = history
      .map(
        (item) => `
          <tr>
            <td>${escapeHtml(
              formatReportTime(
  item.patrol_time,
  companyTimezone
)
            )}</td>
            <td>${escapeHtml(item.site_name)}</td>
            <td>${escapeHtml(item.point_name)}</td>
            <td>${escapeHtml(item.guard_name || "-")}</td>
            <td>${escapeHtml(
              item.schedule_type === "manual"
                ? "Manual Patrol"
                : "Routine Patrol"
            )}</td>
            <td>${escapeHtml(formatStatus(item.display_status))}</td>
            <td>${escapeHtml(
              item.delay_minutes !== null && item.delay_minutes !== undefined
                ? `${item.delay_minutes} minutes`
                : "-"
            )}</td>
            <td>${escapeHtml(item.shift_label || "-")}</td>
            <td>${escapeHtml(
              item.accuracy ? `${Number(item.accuracy).toFixed(2)} m` : "-"
            )}</td>
            <td>${escapeHtml(
              item.latitude && item.longitude
                ? `${item.latitude}, ${item.longitude}`
                : "-"
            )}</td>
          </tr>
        `
      )
      .join("");

    const html = `
      <html>
        <head>
          <title>Completed Patrol History Report</title>
          <style>
            @page { margin: 16mm; }

            body {
              font-family: Arial, sans-serif;
              color: #111;
              margin: 0;
              padding: 28px 34px;
              box-sizing: border-box;
            }

            .report-header {
              display: flex;
              align-items: center;
              justify-content: space-between;
              border-bottom: 3px solid #111827;
              padding-bottom: 18px;
              margin-bottom: 28px;
            }

            .brand-title h1 {
              margin: 0;
              font-size: 28px;
              letter-spacing: 1px;
            }

            .brand-title p {
              margin: 4px 0 0;
              color: #555;
              font-size: 14px;
            }

            .report-meta {
              text-align: right;
              font-size: 13px;
              color: #444;
            }

            .summary-grid {
              display: grid;
              grid-template-columns: 1fr 1fr;
              gap: 10px 28px;
              margin-bottom: 28px;
            }

            .summary-item {
              border-bottom: 1px solid #eee;
              padding-bottom: 8px;
            }

            .label {
              display: block;
              font-size: 11px;
              text-transform: uppercase;
              color: #666;
              letter-spacing: .6px;
              margin-bottom: 3px;
            }

            .value {
              font-size: 15px;
              font-weight: 600;
            }

            h2 {
              margin-top: 30px;
              border-bottom: 1px solid #ddd;
              padding-bottom: 8px;
              font-size: 18px;
            }

            table {
              width: 100%;
              border-collapse: collapse;
              margin-top: 10px;
            }

            th {
              text-align: left;
              background: #111827;
              color: #fff;
              padding: 9px 8px;
              font-size: 12px;
            }

            td {
              border-bottom: 1px solid #eee;
              padding: 9px 8px;
              font-size: 12px;
              vertical-align: top;
            }

            .footer {
              margin-top: 36px;
              padding-top: 14px;
              border-top: 1px solid #ddd;
              font-size: 12px;
              color: #555;
              display: flex;
              justify-content: space-between;
            }
          </style>
        </head>

        <body>
          <div class="report-header">
            <div class="brand-title">
              <h1>AEGIS LINK</h1>
              <p>Security Operations Platform</p>
            </div>

            <div class="report-meta">
              <strong>Completed Patrol History Report</strong><br/>
              Report ID: ${escapeHtml(reportId)}<br/>
              Generated: ${escapeHtml(
                formatReportTime(
  new Date(),
  companyTimezone
)
              )}<br/>
              Generated By: System
            </div>
          </div>

          <div class="summary-grid">
            <div class="summary-item">
              <span class="label">Site</span>
              <span class="value">${escapeHtml(siteName)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Location</span>
              <span class="value">${escapeHtml(siteLocation)}</span>
            </div>

            <div class="summary-item">
              <span class="label">From Date</span>
              <span class="value">${escapeHtml(from || "-")}</span>
            </div>

            <div class="summary-item">
              <span class="label">To Date</span>
              <span class="value">${escapeHtml(to || "-")}</span>
            </div>

            <div class="summary-item">
              <span class="label">Patrol Type</span>
              <span class="value">${escapeHtml(
                type === "manual"
                  ? "Manual Patrols"
                  : type === "recurring"
                  ? "Routine Patrols"
                  : "All Patrols"
              )}</span>
            </div>

            <div class="summary-item">
              <span class="label">Completion Status</span>
              <span class="value">${escapeHtml(
                status === "completed"
                  ? "Completed"
                  : status === "completed_late"
                  ? "Completed Late"
                  : "All Completed"
              )}</span>
            </div>

            <div class="summary-item">
              <span class="label">Total Completed</span>
              <span class="value">${escapeHtml(totalCompleted)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Completed On Time</span>
              <span class="value">${escapeHtml(completedOnTime)}</span>
            </div>

            <div class="summary-item">
              <span class="label">Completed Late</span>
              <span class="value">${escapeHtml(completedLate)}</span>
            </div>

          </div>

          <h2>Completed Patrol Log</h2>

          <table>
            <thead>
              <tr>
                <th>Date / Time</th>
                <th>Site</th>
                <th>Patrol Point</th>
                <th>Guard</th>
                <th>Type</th>
                <th>Status</th>
                <th>Delay</th>
                <th>Shift</th>
                <th>Accuracy</th>
                <th>Coordinates</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>

          <div class="footer">
            <span>Aegis Link Security Operations Platform</span>
            <span>Generated Automatically</span>
          </div>
        </body>
      </html>
    `;

    browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const page = await browser.newPage();

    await page.setContent(html, {
      waitUntil: "networkidle0",
    });

    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
      landscape: true,
    });

    await browser.close();

    res.setHeader("Content-Type", "application/pdf");

    const disposition = req.query.preview === "true" ? "inline" : "attachment";

    res.setHeader(
      "Content-Disposition",
      `${disposition}; filename="${reportId}.pdf"`
    );

    res.send(pdfBuffer);
  } catch (err) {
    if (browser) {
      await browser.close();
    }

    console.error("Completed patrol history PDF error:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});

    res.status(500).json({
      status: "error",
      message: "Failed to generate completed patrol PDF report",
      error: "The request could not be completed.",
    });
  }
});

// Last error boundary: never let parser/driver errors print request data.
app.use(safeRequestError);

async function startBackend() {
  await runMigrations(pool);
  questionnaireRuntime.start();
  await refreshTemporaryAccessExpirations();
  await systemStatusService.initialize();

  const patrolIntegrity =
    await ensurePatrolOccurrenceIntegrity();

  console.log("Patrol occurrence integrity ready:");

  app.listen(PORT, () => {
    console.log("BACKEND_SERVER_JS_DIAG_011");
  });

  startScheduledShiftGenerator();
  startShiftDelayMonitor();
  emailNotifications.start();
  systemStatusService.startMonitor();
  guardOperationalService.start();
  shiftReportVideo.start();

  setInterval(() => {
    refreshTemporaryAccessExpirations().catch((error) => {
      console.error("Temporary access expiration refresh failed:", {code: /^[0-9A-Z]{5}$/.test(error?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(error?.code) ? error.code : 'INTERNAL'});
    });
  }, 5 * 60 * 1000);

  setTimeout(runPatrolPushScheduler, 10000);
  setInterval(runPatrolPushScheduler, 60000);

  const runRandomPatrolGenerator = () =>
    generateRandomPatrolsForCurrentLocalDay(pool).catch((error) => {
      console.error("Random Patrol generator error:", {code: /^[0-9A-Z]{5}$/.test(error?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(error?.code) ? error.code : 'INTERNAL'});
    });
  setTimeout(runRandomPatrolGenerator, 15000);
  setInterval(runRandomPatrolGenerator, 60000);
}

startBackend().catch((err) => {
  console.error("Backend startup failed:", {code: /^[0-9A-Z]{5}$/.test(err?.code || '') || ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND'].includes(err?.code) ? err.code : 'INTERNAL'});
  process.exit(1);
});






