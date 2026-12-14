'use strict';
const crypto=require('node:crypto');
const CHUNK_BYTES=6*1024*1024,MAX_BYTES=50*1024*1024;
function fail(code,status=400){const e=new Error(code);e.code=code;e.statusCode=status;throw e;}
function uuid(value){if(typeof value!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))fail('VIDEO_INVALID_ID');return value.toLowerCase();}
function integer(v,min,max,code='VIDEO_INVALID_INPUT'){const n=Number(v);if(!Number.isSafeInteger(n)||n<min||n>max)fail(code);return n;}
function admin(auth,kind){const permission=['live','talk'].includes(kind)?'shift_reports.live_view':'shift_reports.video_view';if(!auth||auth.access_mode==='read_only'||(auth.tenant_context_active&&!auth.tenant_context_can_mutate))fail('VIDEO_PREVIEW_FORBIDDEN',403);const has=p=>auth.is_system_owner||auth.permissions?.includes('*')||auth.permissions?.includes(p);if(kind==='talk'&&!has('shift_reports.live_talk'))fail('PERMISSION_DENIED',403);if(!has('shift_reports.view')||!has(permission)||(kind==='playback'&&!has('exports.view')))fail('PERMISSION_DENIED',403);return integer(auth.effective_company_id,1,2147483647,'VIDEO_COMPANY_REQUIRED');}
function guardIdentity(g){if(!g||g.access_mode!=='standard')fail('VIDEO_PREVIEW_FORBIDDEN',403);return{companyId:integer(g.company_id,1,2147483647),siteId:integer(g.site_id,1,2147483647),guardId:integer(g.guard_id,1,2147483647),sessionId:integer(g.session_id,1,2147483647)};}
const captureIdentity=c=>({companyId:Number(c.company_id),siteId:Number(c.site_id),guardId:Number(c.guard_id),sessionId:Number(c.session_id),captureId:c.id});
function submissionDigest(input){return crypto.createHash('sha256').update(JSON.stringify({category:input.category,priority:input.priority,message:input.message,files:input.files.map(f=>({name:f.originalname||'',mime:f.mimeType,hash:crypto.createHash('sha256').update(f.buffer).digest('hex')}))})).digest('hex');}
module.exports={CHUNK_BYTES,MAX_BYTES,fail,uuid,integer,admin,guardIdentity,captureIdentity,submissionDigest};
