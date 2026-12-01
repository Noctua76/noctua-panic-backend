# CI-only rehearsal: base is the exact normal production image built in this job.
# --network=none and --no-cache force hydration to run without either external source.
FROM aegis-questionnaire-review AS history-offline-baseline
RUN rm -f release/notification-history-bundle.json release/notification-history-bundle.verification.json
RUN node release/bundle-notification-history.cjs
RUN node <<'NODE'
const assert=require('node:assert/strict');
const {sources,emptyCheckpoint}=require('./release/notification-checkpoint.cjs');
const checkpoints=require('./release/notification-history-bundle.json');
const verification=require('./release/notification-history-bundle.verification.json');
for(const source of sources){assert.deepEqual(checkpoints[source.repo],emptyCheckpoint(source));assert.equal(verification[source.repo].status,'unavailable');assert.equal(verification[source.repo].selected_from,'accepted_baseline');}
const {deriveHistory}=require('./settings/notification-history');
const history=deriveHistory(sources[0],[]);
assert.equal(history['guard.patrol_reminder_minutes'].last_changed_at,'2026-09-17T21:15:44Z');
assert.equal(history['guard.patrol_reminders'].last_changed_at,null);
console.log('OFFLINE_IMAGE_BASELINE_AND_HONEST_VERIFICATION_PASS');
NODE

FROM aegis-questionnaire-review AS history-offline-retained
RUN node <<'NODE'
const fs=require('node:fs');
const {sources,emptyCheckpoint,appendCheckpoint}=require('./release/notification-checkpoint.cjs');
const checkpoints=Object.fromEntries(sources.map(source=>[source.repo,emptyCheckpoint(source)]));
const source=sources[0];
// Synthetic public fixture only; never used by the normal production image.
const receipts=[16,15].map((value,index)=>({id:index+1,deployment_id:100+index,sha:'a'.repeat(40),at:new Date(Date.parse(source.seedAt)+(index+1)*60000).toISOString(),environment:source.environment,status_actor_id:null,status_actor_login:null,snapshot:{version:1,parameters:{...source.seed,'guard.patrol_reminder_minutes':{...source.seed['guard.patrol_reminder_minutes'],value}}}}));
checkpoints[source.repo]=appendCheckpoint(checkpoints[source.repo],receipts,source);
fs.writeFileSync('release/notification-history-bundle.json',JSON.stringify(checkpoints));
NODE
RUN node release/bundle-notification-history.cjs
RUN node <<'NODE'
const assert=require('node:assert/strict');
const {sources,validateCheckpoint}=require('./release/notification-checkpoint.cjs');
const checkpoints=require('./release/notification-history-bundle.json');
const verification=require('./release/notification-history-bundle.verification.json');
assert.equal(validateCheckpoint(checkpoints[sources[0].repo],sources[0]).receipts.length,2);
for(const source of sources){assert.equal(verification[source.repo].status,'unavailable');assert.equal(verification[source.repo].selected_from,'verified_local_or_bundled');}
const {deriveHistory}=require('./settings/notification-history');
assert.equal(deriveHistory(sources[0],checkpoints[sources[0].repo].receipts)['guard.patrol_reminder_minutes'].events.length,3);
console.log('OFFLINE_IMAGE_VERIFIED_HISTORY_RETAINED_PASS');
NODE
