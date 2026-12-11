'use strict';

// Adapter boundary: shared workers know neither this transport nor its credentials.
function createPostmarkProvider({env = process.env, fetchImpl = globalThis.fetch} = {}) {
  const outcome = (status, safeErrorCode = null, messageId = null) =>
    ({status, provider: 'postmark', messageId, safeErrorCode});
  return {
    async send({to, subject, text, metadata = {}, timeoutMs = 10000}) {
      // Reject lists/display names/header injection even when used outside the worker.
      if (typeof to !== 'string' || !/^[^\s,;<>@]+@[^\s,;<>@]+$/.test(to)) {
        return outcome('failed', 'EMAIL_DESTINATION_INVALID');
      }
      if (!env.POSTMARK_SERVER_TOKEN) return outcome('failed', 'EMAIL_NOT_CONFIGURED');
      const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 10000) : 10000;
      try {
        const response = await fetchImpl('https://api.postmarkapp.com/email', {
          method: 'POST', signal: AbortSignal.timeout(timeout),
          headers: {Accept: 'application/json', 'Content-Type': 'application/json',
            'X-Postmark-Server-Token': env.POSTMARK_SERVER_TOKEN},
          body: JSON.stringify({From: env.SMTP_FROM || 'info@eliaskalyvas.gr', To: to,
            Subject: subject, TextBody: text, MessageStream: 'outbound', Metadata: metadata}),
        });
        const result = await response.json().catch(() => null);
        if (response.ok && result?.ErrorCode === 0 && typeof result.MessageID === 'string') {
          return outcome('sent', null, result.MessageID.slice(0, 100));
        }
        // Preserve the accepted policy: only explicit rate rejection retries.
        if (response.status === 429) return outcome('retry', 'EMAIL_RATE_LIMITED');
        if (result?.ErrorCode > 0) return outcome('failed', 'EMAIL_PROVIDER_REJECTED');
        return outcome('unknown', 'EMAIL_PROVIDER_OUTCOME_UNKNOWN');
      } catch {
        return outcome('unknown', 'EMAIL_TRANSPORT_OUTCOME_UNKNOWN');
      }
    },
  };
}

module.exports = {createPostmarkProvider};
