const { createClient } = require("@supabase/supabase-js");
const WebSocket = require("ws");

function createSupabaseGuardReportsStorage({
  env = process.env,
  createClientImpl = createClient,
} = {}) {
  const url = env.SUPABASE_URL;
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = env.SUPABASE_GUARD_REPORTS_BUCKET;

  if (!url || !serviceRoleKey || !bucket) {
    throw new Error(
      "SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_GUARD_REPORTS_BUCKET are required"
    );
  }

  const client = createClientImpl(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: WebSocket },
  });

  return Object.freeze({
    bucket,

    async upload(storagePath, buffer, mimeType) {
      const { error } = await client.storage
        .from(bucket)
        .upload(storagePath, buffer, {
          contentType: mimeType,
          upsert: false,
        });

      if (error) throw error;
      return { storagePath };
    },

    async remove(storagePaths) {
      if (!Array.isArray(storagePaths) || storagePaths.length === 0) return;
      const { error } = await client.storage.from(bucket).remove(storagePaths);
      if (error) throw error;
    },

    async createSignedUrl(storagePath, expiresInSeconds = 300) {
      const { data, error } = await client.storage
        .from(bucket)
        .createSignedUrl(storagePath, expiresInSeconds);

      if (error) throw error;
      if (!data?.signedUrl) throw new Error("Supabase did not return a signed URL");
      return data.signedUrl;
    },

    async download(storagePath) {
      const { data, error } = await client.storage.from(bucket).download(storagePath);
      if (error) throw error;
      if (!data) throw new Error("Supabase did not return attachment data");
      return Buffer.from(await data.arrayBuffer());
    },
  });
}

module.exports = { createSupabaseGuardReportsStorage };

// Deliberately separate from the existing image upload contract. No browser receives these credentials.
function createSupabaseShiftVideoStorage({env=process.env,createClientImpl=createClient,fetchImpl=globalThis.fetch}={}) {
  const {fail,CHUNK_BYTES}=require('../reports/video/contract');
  const base=env.SUPABASE_URL,key=env.SUPABASE_SERVICE_ROLE_KEY,bucket=env.SUPABASE_SHIFT_VIDEO_BUCKET;
  if(!base||!key||!bucket)fail('VIDEO_STORAGE_UNCONFIGURED',503);
  const api=new URL(base);if(api.protocol!=='https:'||api.username||api.password)fail('VIDEO_STORAGE_CONFIGURATION',503);
  const direct=new URL(api.origin);if(direct.hostname.endsWith('.supabase.co')&&!direct.hostname.endsWith('.storage.supabase.co'))direct.hostname=direct.hostname.replace('.supabase.co','.storage.supabase.co');
  const endpoint=direct.origin+'/storage/v1/upload/resumable';
  const client=createClientImpl(base,key,{auth:{persistSession:false,autoRefreshToken:false},realtime:{transport:WebSocket},global:{fetch:(input,init={})=>fetchImpl(input,{...init,redirect:'error',signal:AbortSignal.timeout(15000)})}});
  const headers={Authorization:'Bearer '+key,apikey:key,'Tus-Resumable':'1.0.0'};let checked=0;
  const validPath=p=>{if(typeof p!=='string'||!/^company-\d+\/site-\d+\/capture-[0-9a-f-]{36}\/video$/.test(p))fail('VIDEO_STORAGE_PATH_INVALID');return p;};
  const validUrl=u=>{let v;try{v=new URL(u);}catch{fail('VIDEO_UPLOAD_URL_INVALID');}if(v.origin!==direct.origin||!v.pathname.startsWith('/storage/v1/upload/resumable/')||v.username||v.password||v.hash)fail('VIDEO_UPLOAD_URL_INVALID');return v.href;};
  async function send(url,init={}){let r;try{r=await fetchImpl(url,{...init,headers:{...headers,...init.headers},redirect:'error',signal:AbortSignal.timeout(15000)});}catch{fail('VIDEO_STORAGE_UNAVAILABLE',503);}if(r.status===404||r.status===410)fail('VIDEO_UPLOAD_EXPIRED',409);if(r.status===409)fail('VIDEO_UPLOAD_CONFLICT',409);if(!r.ok)fail(r.status===413?'VIDEO_SIZE_LIMIT':'VIDEO_STORAGE_UNAVAILABLE',r.status===413?413:503);return r;}
  async function assertReady(){if(Date.now()-checked<30000)return;const {data,error}=await client.storage.getBucket(bucket);if(error||!data||data.public!==false)fail('VIDEO_PRIVATE_BUCKET_REQUIRED',503);if(data.allowed_mime_types&&!['video/mp4','video/webm'].every(m=>data.allowed_mime_types.includes(m)))fail('VIDEO_BUCKET_MIME_CONFIGURATION',503);checked=Date.now();}
  return Object.freeze({bucket,assertReady,
    async begin(path,length,mime){await assertReady();validPath(path);const metadata=Object.entries({bucketName:bucket,objectName:path,contentType:mime,cacheControl:'0'}).map(([k,v])=>k+' '+Buffer.from(String(v)).toString('base64')).join(',');const r=await send(endpoint,{method:'POST',headers:{'Upload-Length':String(length),'Upload-Metadata':metadata,'x-upsert':'false'}});return validUrl(new URL(r.headers.get('Location'),endpoint).href);},
    async offset(url){const r=await send(validUrl(url),{method:'HEAD'});const n=Number(r.headers.get('Upload-Offset'));if(!Number.isSafeInteger(n)||n<0)fail('VIDEO_UPLOAD_OFFSET_INVALID',503);return n;},
    async append(url,offset,buffer){if(!Buffer.isBuffer(buffer)||!buffer.length||buffer.length>CHUNK_BYTES)fail('VIDEO_CHUNK_LIMIT',413);const r=await send(validUrl(url),{method:'PATCH',headers:{'Upload-Offset':String(offset),'Content-Type':'application/offset+octet-stream'},body:buffer});const n=Number(r.headers.get('Upload-Offset'));if(n!==offset+buffer.length)fail('VIDEO_UPLOAD_OFFSET_INVALID',503);return n;},
    async info(path){validPath(path);const {data,error}=await client.storage.from(bucket).info(path);if(error){if(['404','NoSuchKey','not_found'].includes(String(error.statusCode||error.code)))return null;fail('VIDEO_STORAGE_UNAVAILABLE',503);}return data;},
    async download(path,maxBytes){validPath(path);const r=await send(api.origin+'/storage/v1/object/authenticated/'+encodeURIComponent(bucket)+'/'+path,{method:'GET'});const blocks=[];let total=0;try{for await(const block of r.body){total+=block.length;if(total>maxBytes){await r.body.cancel?.().catch(()=>{});fail('VIDEO_SIZE_LIMIT',413);}blocks.push(Buffer.from(block));}}catch(e){if(e.statusCode)throw e;fail('VIDEO_STORAGE_UNAVAILABLE',503);}return Buffer.concat(blocks,total);},
    async remove(path,url){validPath(path);if(url){try{await send(validUrl(url),{method:'DELETE'});}catch(e){if(!['VIDEO_UPLOAD_EXPIRED','VIDEO_UPLOAD_CONFLICT'].includes(e.code))throw e;}}const {error}=await client.storage.from(bucket).remove([path]);if(error)fail('VIDEO_STORAGE_UNAVAILABLE',503);},
  });
}
module.exports.createSupabaseShiftVideoStorage=createSupabaseShiftVideoStorage;
