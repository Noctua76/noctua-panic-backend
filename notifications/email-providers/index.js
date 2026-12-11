'use strict';
const {createPostmarkProvider} = require('./postmark');

// Internal allowlist, not a dynamic import path or company-facing setting.
function createEmailProvider({env = process.env, fetchImpl = globalThis.fetch} = {}) {
  const selected = env.EMAIL_PROVIDER === undefined ? 'postmark' : String(env.EMAIL_PROVIDER).trim().toLowerCase();
  if (selected === 'postmark') return createPostmarkProvider({env, fetchImpl});
  // Unknown configuration never falls back, leaks the supplied value, or prevents
  // the operational Backend from starting. The ledger records a terminal failure.
  return {async send() {return {status: 'failed', provider: 'unconfigured',
    messageId: null, safeErrorCode: 'EMAIL_PROVIDER_UNSUPPORTED'};}};
}

module.exports = {createEmailProvider};
