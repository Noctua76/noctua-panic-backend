const { createAlertRecipientResolver } = require("./recipients");
const { createVonageProvider, sanitizeProviderError } = require("./vonage");

const NO_ACTIVE_RECIPIENTS_REASON =
  "No active alert recipients configured for this company";

function channelSummary(results) {
  const attempted = results.length;
  const submitted = results.filter((item) => item.status === "submitted").length;
  const failed = attempted - submitted;

  let status = "not_attempted";
  if (attempted > 0 && failed === 0) status = "completed";
  else if (submitted > 0 && failed > 0) status = "partial_failure";
  else if (attempted > 0) status = "failed";

  return { attempted, submitted, failed, status };
}

function overallStatus(sms, voice) {
  const attempted = sms.attempted + voice.attempted;
  const submitted = sms.submitted + voice.submitted;
  const failed = sms.failed + voice.failed;

  if (attempted === 0 || submitted === 0) return "failed";
  if (failed > 0) return "partial_failure";
  return "completed";
}

function publicNotification(notification) {
  const result = {
    phone: notification.phone,
    status: notification.status,
    provider: notification.provider,
    error_message: notification.error_message || null,
  };

  if (Object.hasOwn(notification, "provider_message_id")) {
    result.provider_message_id = notification.provider_message_id;
    result.provider_status_code = notification.provider_status_code;
  }
  if (Object.hasOwn(notification, "provider_call_uuid")) {
    result.provider_call_uuid = notification.provider_call_uuid;
  }

  return result;
}

function createAlertDispatcher({ pool, env = process.env, fetchImpl = fetch, voiceClient, onTestReserved = () => {} }) {
  const recipientResolver = createAlertRecipientResolver({ pool, env });
  const provider = createVonageProvider({ env, fetchImpl, voiceClient });

  async function recordRecipientResult({ mode, source, companyId, context, channel, result }) {
    const success = result.status === "submitted";
    const eventType = channel === "sms"
      ? "SMS_NOTIFICATION_RESULT"
      : success ? "VOICE_CALL_SUBMITTED" : "VOICE_CALL_FAILED";

    await pool.query(
      `
      INSERT INTO alert_events (
        event_type, mode, source, status, company_id, incident_id,
        site_id, guard_id, recipient_phone, provider,
        provider_message_id, provider_call_uuid, voice_attempted,
        voice_status, event_payload
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb
      )
      `,
      [
        eventType,
        mode,
        source,
        result.status,
        companyId,
        context.incident_id || null,
        context.site_id || null,
        context.guard_id || null,
        result.phone,
        result.provider,
        result.provider_message_id || null,
        result.provider_call_uuid || null,
        channel === "voice" ? 1 : 0,
        channel === "voice" ? result.status : null,
        JSON.stringify({
          channel,
          ...(context.test_id ? {test_id: context.test_id} : {}),
          provider_status_code: result.provider_status_code || null,
          error: result.error_message || null,
        }),
      ]
    );
  }

  async function recordSummary({ mode, source, companyId, context, recipientResolution, result }) {
    const summary = await pool.query(
      `
      INSERT INTO alert_events (
        event_type, mode, source, status, company_id, incident_id,
        site_id, guard_id, recipients_count, sms_attempted,
        sms_submitted, sms_sent, sms_failed, voice_attempted,
        voice_submitted, voice_failed, voice_status, provider, event_payload
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,$13,$14,$15,$16,$17,$18::jsonb
      )
      RETURNING id
      `,
      [
        "WEBAPP_ALERT",
        mode,
        source,
        result.status,
        companyId,
        context.incident_id || null,
        context.site_id || null,
        context.guard_id || null,
        result.recipients_count,
        result.sms.attempted,
        result.sms.submitted,
        result.sms.failed,
        result.voice.attempted,
        result.voice.submitted,
        result.voice.failed,
        result.voice.status,
        "vonage",
        JSON.stringify({
          mode,
          recipient_source: recipientResolution.source,
          fallback_used: recipientResolution.fallback_used,
          result,
        }),
      ]
    );

    return summary.rows[0] || null;
  }

  // Reserve and commit the one canonical history row before touching a provider.
  // Its existing INSERT trigger captures the durable email source in this transaction.
  async function reserveTestAlert({ companyId, source, testId = null }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (testId !== null) {
        const existing = await client.query(`SELECT id, event_payload FROM alert_events
          WHERE id=$1 AND company_id=$2 AND event_type='test_alert' AND mode='test' FOR UPDATE`, [testId, companyId]);
        if (!existing.rows[0]) throw new Error("TEST_ALERT_NOT_FOUND");
        await client.query("COMMIT");
        // Reopening an existing event never repeats phone side effects. An interrupted
        // attempt remains visibly processing/unknown until its outcome is reconciled.
        return {id: existing.rows[0].id, replayed: true,
          result: {...existing.rows[0].event_payload.result, test_id: existing.rows[0].id}};
      }
      const initial = {status: "processing", mode: "test", source, tested_at: new Date().toISOString(),
        recipients_count: 0, recipient_source: "pending", fallback_used: false,
        sms: {...channelSummary([]), status: "pending"}, voice: {...channelSummary([]), status: "pending"},
        notifications: {sms: [], voice: []}};
      const inserted = await client.query(`INSERT INTO alert_events (
          event_type,mode,source,status,company_id,recipients_count,provider,event_payload
        ) SELECT 'test_alert','test',$1,'processing',c.id,0,'vonage',$3::jsonb
          FROM companies c WHERE c.id=$2 AND c.status IN ('active','pilot') RETURNING id`,
        [source,companyId,JSON.stringify({mode:"test",phone_dispatch_state:"dispatching",result:initial})]);
      const id = inserted.rows[0]?.id;
      if (!id) throw new Error("TEST_ALERT_COMPANY_UNAVAILABLE");
      await client.query("COMMIT");
      return {id, replayed:false, result:{...initial,test_id:id}};
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async function updateTestSummary({companyId,source,result}) {
    const updated = await pool.query(`UPDATE alert_events SET status=$3,
      recipients_count=$4,sms_attempted=$5,sms_submitted=$6,sms_sent=$6,sms_failed=$7,
      voice_attempted=$8,voice_submitted=$9,voice_failed=$10,voice_status=$11,
      event_payload=$12::jsonb
      WHERE id=$1 AND company_id=$2 AND event_type='test_alert' AND mode='test' RETURNING id`,
      [result.test_id,companyId,result.status,result.recipients_count,result.sms.attempted,
        result.sms.submitted,result.sms.failed,result.voice.attempted,result.voice.submitted,
        result.voice.failed,result.voice.status,JSON.stringify({mode:"test",source,
          recipient_source:result.recipient_source,fallback_used:result.fallback_used,
          phone_dispatch_state:"completed",result})]);
    if (!updated.rows[0]) throw new Error("TEST_ALERT_SUMMARY_UNAVAILABLE");
  }

  async function dispatchTestAlert({source,companyId,message,test_id}) {
    const reserved = await reserveTestAlert({companyId,source,testId:test_id});
    // The callback only wakes the independent email worker; its failure cannot gate phones.
    try { Promise.resolve(onTestReserved(reserved.id)).catch(() => {}); } catch {}
    if (reserved.replayed) return reserved.result;
    const result = reserved.result;
    const context = {incident_id:null,site_id:null,guard_id:null,test_id:reserved.id};
    try {
      const resolution = await recipientResolver.getAlertRecipientsForCompany(companyId);
      const recipients = resolution.recipients;
      const attempt = async (channel, recipient) => {
        try {
          const raw = channel === "sms"
            ? await provider.sendSms(recipient.phone,message)
            : await provider.startVoiceCall(recipient.phone,context);
          return {...publicNotification(raw), test_id:reserved.id};
        } catch {
          return {phone:recipient.phone,status:"failed",provider:"vonage",test_id:reserved.id,
            error_message:channel === "sms" ? "TEST_SMS_PROVIDER_FAILED" : "TEST_VOICE_PROVIDER_FAILED"};
        }
      };
      const [sms,voice] = await Promise.all([
        Promise.all(recipients.filter(r=>r.sms_enabled).map(r=>attempt("sms",r))),
        Promise.all(recipients.filter(r=>r.voice_enabled).map(r=>attempt("voice",r))),
      ]);
      Object.assign(result,{recipients_count:recipients.length,recipient_source:resolution.source,
        fallback_used:resolution.fallback_used,notifications:{sms,voice},
        sms:channelSummary(sms),voice:channelSummary(voice)});
      result.status = overallStatus(result.sms,result.voice);
      if (!recipients.length) result.reason = NO_ACTIVE_RECIPIENTS_REASON;
      for (const [channel,notifications] of [["sms",sms],["voice",voice]]) {
        for (const notification of notifications) {
          try { await recordRecipientResult({mode:"test",source,companyId,context,channel,result:notification}); }
          catch { result.audit_status="failed"; result.audit_error_code="TEST_PHONE_AUDIT_FAILED"; }
        }
      }
    } catch {
      // A lookup/pipeline failure still retains the canonical ID and queued email.
      result.status="failed"; result.reason="TEST_PHONE_DISPATCH_FAILED";
      result.sms=channelSummary([]); result.voice=channelSummary([]);
    }
    try { await updateTestSummary({companyId,source,result}); }
    catch { result.audit_status="failed"; result.audit_error_code="TEST_SUMMARY_WRITE_FAILED"; }
    return result;
  }

  async function dispatchAlertNotifications({
    mode,
    source,
    companyId,
    message,
    incident_id = null,
    site_id = null,
    guard_id = null,
    test_id = null,
  }) {
    if (!companyId) throw new Error("Authenticated company context is required");
    if (!message) throw new Error("Alert message is required");

    if (mode === "test") return dispatchTestAlert({source,companyId,message,test_id});

    const context = { incident_id, site_id, guard_id };
    const recipientResolution = await recipientResolver.getAlertRecipientsForCompany(companyId);
    const recipients = recipientResolution.recipients;
    const smsRecipients = recipients.filter((item) => item.sms_enabled);
    const voiceRecipients = recipients.filter((item) => item.voice_enabled);

    const [smsRaw, voiceRaw] = await Promise.all([
      Promise.all(smsRecipients.map((item) => provider.sendSms(item.phone, message))),
      Promise.all(voiceRecipients.map((item) => provider.startVoiceCall(item.phone, context))),
    ]);
    const smsNotifications = smsRaw.map(publicNotification);
    const voiceNotifications = voiceRaw.map(publicNotification);
    const sms = channelSummary(smsNotifications);
    const voice = channelSummary(voiceNotifications);
    const result = {
      status: overallStatus(sms, voice),
      mode,
      source,
      tested_at: mode === "test" ? new Date().toISOString() : null,
      recipients_count: recipients.length,
      recipient_source: recipientResolution.source,
      fallback_used: recipientResolution.fallback_used,
      sms,
      voice,
      notifications: { sms: smsNotifications, voice: voiceNotifications },
    };
    if (recipients.length === 0) {
      result.reason = NO_ACTIVE_RECIPIENTS_REASON;
    }

    for (const notification of smsNotifications) {
      await recordRecipientResult({ mode, source, companyId, context, channel: "sms", result: notification });
    }
    for (const notification of voiceNotifications) {
      await recordRecipientResult({ mode, source, companyId, context, channel: "voice", result: notification });
    }
    const summary = await recordSummary({
      mode,
      source,
      companyId,
      context,
      recipientResolution,
      result,
    });
    if (mode === "test" && summary?.id) {
      result.test_id = summary.id;
    }

    return result;
  }

  return {
    dispatchAlertNotifications,
    getAlertRecipientsForCompany: recipientResolver.getAlertRecipientsForCompany,
    provider,
  };
}

module.exports = {
  channelSummary,
  createAlertDispatcher,
  NO_ACTIVE_RECIPIENTS_REASON,
  overallStatus,
  sanitizeProviderError,
};
