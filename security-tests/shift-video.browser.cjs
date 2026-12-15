/* Local synthetic camera + real LiveKit SFU + real PostgreSQL + actual Guard/Dashboard UI.
 * No production server, credentials, telephony, email, push or Cloud media is contacted. */
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),{spawn,execFileSync}=require('node:child_process');
const {Pool}=require('pg'),express=require('express'),cors=require('cors'),puppeteer=require('puppeteer');
const {runMigrations}=require('../database/run-migrations'),{Keyring}=require('../questionnaire/crypto');
const {createShiftReportVideoRuntime}=require('../reports/video/routes'),{createLiveKitProvider}=require('../reports/video/livekit'),{createShiftReportsRouter}=require('../reports/shift-reports');
const root=path.resolve(__dirname,'..'),guardRoot=path.resolve(process.env.AEGIS_VIDEO_GUARD_SOURCE||path.join(root,'../guard')),dashboardRoot=path.resolve(process.env.AEGIS_VIDEO_DASHBOARD_SOURCE||path.join(root,'../dashboard'));
const output=process.env.AEGIS_VIDEO_SCREENSHOTS||path.join(root,'../evidence/video-browser'),secret='synthetic-local-livekit-key-for-video-acceptance-only';
const microphone=process.env.AEGIS_VIDEO_MICROPHONE==='true';
const recordOnly=process.env.AEGIS_VIDEO_RECORD_ONLY==='true';
const resilience=process.env.AEGIS_VIDEO_RESILIENCE==='true';
const conversation=!recordOnly&&(microphone||process.env.AEGIS_VIDEO_ADMIN_ONLY==='true');
const guardTone=439,adminTone=997;
const requestStart=Date.now();
const checks=[],children=[],servers=[];let pool,adminPool,database,browser,viewerBrowser,vite,runtime;const errors=[],requests=[];
const guard={company_id:1,site_id:1,guard_id:1,session_id:1,access_mode:'standard'};
const permissions=['shift_reports.live_talk','dashboard.view','shift_reports.read','shift_reports.acknowledge','shift_reports.view','shift_reports.live_view','shift_reports.video_view','exports.view','sites.view','guards.view'];
const auth={effective_company_id:1,company_id:1,user_id:1,session_id:1,access_mode:'standard',authorization_version:1,permissions};
let uploadBlocked=false,listUnavailable=false,stage='initial',reservationGate=null,reservationEntered=false;
function requestProfile() {
 const counts = new Map();
 for (const { actor, method, path } of requests) {
  const route = path.replace(/\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=\/|$)/gi, '/:id')
   .replace(/\/\d+(?=\/|$)/g, '/:id');
  const key = actor + ' ' + method + ' ' + route;
  counts.set(key, (counts.get(key) || 0) + 1);
 }
 return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}
async function bounded(promise,label,ms=20000){stage=label;console.log('STAGE_'+label);let timer;try{return await Promise.race([promise,new Promise((_,no)=>timer=setTimeout(()=>no(Error('STAGE_DEADLINE_'+label)),ms))]);}finally{clearTimeout(timer);}}
function storage(){const sessions=new Map(),objects=new Map();return{objects,assertReady:async()=>{},begin:async(p,n)=>{const u='https://synthetic-storage.invalid/'+crypto.randomUUID();sessions.set(u,{p,n,b:Buffer.alloc(0)});return u;},offset:async u=>sessions.get(u).b.length,append:async(u,offset,b)=>{if(uploadBlocked){const e=Error('VIDEO_STORAGE_UNAVAILABLE');e.code=e.message;e.statusCode=503;throw e;}const s=sessions.get(u);assert.equal(offset,s.b.length);s.b=Buffer.concat([s.b,b]);if(s.b.length===s.n)objects.set(s.p,s.b);return s.b.length;},info:async p=>objects.has(p)?{size:objects.get(p).length}:null,download:async p=>objects.get(p),remove:async p=>objects.delete(p)};}
const listen=app=>new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));servers.push(s);});
const wait=async(fn,label,ms=20000)=>{const until=Date.now()+ms;while(Date.now()<until){if(await fn())return;await new Promise(r=>setTimeout(r,150));}throw Error('ACCEPTANCE_DEADLINE: '+label);};
async function receivedAudio(page,selector){return page.evaluate(async selector=>{const element=document.querySelector(selector);if(!element?.srcObject)return false;const context=new AudioContext(),source=context.createMediaStreamSource(element.srcObject),analyser=context.createAnalyser();analyser.fftSize=1024;source.connect(analyser);try{await context.resume();const data=new Float32Array(1024);for(let n=0;n<100;n++){analyser.getFloatTimeDomainData(data);if(data.reduce((sum,v)=>sum+v*v,0)/data.length>0.000001)return true;await new Promise(r=>setTimeout(r,100));}return false;}finally{source.disconnect();await context.close();}},selector);}
function microphoneFixture(name,frequency){
 const file=path.join(output,name+'.wav');
 execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency='+frequency+':sample_rate=48000','-t','5','-y',file]);
 return '--use-file-for-fake-audio-capture='+file;
}
function verifyConversationFile(bytes,mime){
 const file=path.join(output,'synthetic-conversation.'+(mime==='video/mp4'?'mp4':'webm'));
 fs.writeFileSync(file,bytes);
 const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=index,codec_type:packet=stream_index,pts_time,duration_time','-of','json',file],{encoding:'utf8'}));
 assert.deepEqual(probe.streams.map(s=>s.codec_type).sort(),['audio','video'],'Exactly one playable track per media kind');
 const timeline=kind=>{
  const index=probe.streams.find(s=>s.codec_type===kind).index;
  const packets=probe.packets.filter(p=>p.stream_index===index&&Number.isFinite(Number(p.pts_time)));
  return [Math.min(...packets.map(p=>Number(p.pts_time))),Math.max(...packets.map(p=>Number(p.pts_time)+Number(p.duration_time||0)))];
 };
 const [videoStart,videoEnd]=timeline('video'),[audioStart,audioEnd]=timeline('audio');
 assert.ok(Math.abs(audioStart-videoStart)<0.25&&Math.abs(audioEnd-videoEnd)<0.35,
  'Audio and video share the capture timeline: '+JSON.stringify({audioStart,audioEnd,videoStart,videoEnd}));
 const hz=16000,samples=execFileSync('ffmpeg',['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar',String(hz),'-f','s16le','pipe:1'],{maxBuffer:8000000});
 const windowSize=hz/5,frames=[];
 const tone=(start,frequency)=>{
  let cosine=0,sine=0;
  for(let n=0;n<windowSize;n++){
   const sample=samples.readInt16LE(2*(start+n))/32768,angle=2*Math.PI*frequency*n/hz;
   cosine+=sample*Math.cos(angle);sine+=sample*Math.sin(angle);
  }
  return 2*Math.hypot(cosine,sine)/windowSize;
 };
 for(let start=0;2*(start+windowSize)<=samples.length;start+=windowSize)
  frames.push({guard:tone(start,guardTone)>0.003,admin:tone(start,adminTone)>0.003});
 const active=frames.findIndex(f=>f.admin),last=frames.findLastIndex(f=>f.admin);
 assert.ok(active>=2&&(resilience||last<frames.length-2)&&frames.filter(f=>f.admin).length>=4,'Administrator appears in the download only during the call');
 if(microphone){
  assert.ok(frames.slice(0,active).some(f=>f.guard)&&(resilience?frames.slice(active+1,last):frames.slice(last+1)).some(f=>f.guard&&!f.admin),'Guard voice survives before and after the conversation');
  assert.ok(frames.filter(f=>f.admin&&f.guard).length>=4,'Both distinct sources recorded during overlapping speech');
 }else{
  assert.ok(frames.every(f=>!f.guard),'Guard microphone remains off in the stored conversation');
 }
}
async function main(){
 const url=process.env.TEST_DATABASE_URL;assert.ok(url,'Isolated TEST_DATABASE_URL required');assert.ok(['127.0.0.1','localhost','::1'].includes(new URL(url).hostname));
 adminPool=new Pool({connectionString:url});database='video_browser_'+process.pid;await adminPool.query('CREATE DATABASE '+database+' TEMPLATE template0');const local=new URL(url);local.pathname='/'+database;pool=new Pool({connectionString:local.toString(),max:8,options:'-c timezone=UTC'});
 await pool.query('DROP SCHEMA public CASCADE');await pool.query(fs.readFileSync(path.join(root,'test/fixtures/guard-operational-production-schema.sql'),'utf8'));
 await pool.query('SET search_path=public;SET check_function_bodies=on');
 const names=[...fs.readFileSync(path.join(root,'database/run-migrations.js'),'utf8').matchAll(/"(2026-[^"]+\.sql)"/g)].map(m=>m[1]);for(const n of names.slice(0,names.indexOf('2026-12-05-guard-operational-intelligence.sql')))await pool.query('INSERT INTO schema_migrations(name) VALUES($1)',[n]);await runMigrations(pool);
 await pool.query(`INSERT INTO companies(id,name,site_prefix,timezone) VALUES(1,'Synthetic ALD','SYN','Europe/Athens'),(2,'Other Synthetic Tenant','TWO','Europe/Athens');INSERT INTO sites(id,company_id,name,site_number,site_code) VALUES(1,1,'Synthetic ALD Test Site',1,'SYN-001'),(2,2,'Foreign Synthetic Site',1,'TWO-001');INSERT INTO guards(id,full_name,username,site_id) VALUES(1,'Synthetic Guard Alpha','video.guard',1);INSERT INTO users(id,full_name,username,password_hash,company_id,role,must_change_password) VALUES(1,'Synthetic Supervisor','video.supervisor','synthetic',1,'supervisor',false);INSERT INTO user_dashboard_roles(user_id,role_id) SELECT u.id,r.id FROM users u JOIN dashboard_roles r ON r.code=u.role;INSERT INTO admin_sessions(id,user_id,login_time,session_token) VALUES(1,1,now(),'SYNTHETIC-ADMIN');INSERT INTO guard_sessions(id,guard_id,site_id,scheduled_shift_start,scheduled_shift_end) VALUES(1,1,1,now() AT TIME ZONE 'Europe/Athens'-interval '1 hour',now() AT TIME ZONE 'Europe/Athens'+interval '4 hours');INSERT INTO shift_report_video_policies(company_id,enabled,configured_by,reason,audio_enabled,voice_enabled) VALUES(1,true,1,'Synthetic browser acceptance only',${microphone||conversation},${conversation})`);
 await pool.query("INSERT INTO users(id,full_name,username,password_hash,company_id,role,must_change_password) VALUES(2,'Second Synthetic Supervisor','video.supervisor2','synthetic',1,'supervisor',false);INSERT INTO user_dashboard_roles(user_id,role_id) SELECT 2,id FROM dashboard_roles WHERE code='supervisor';INSERT INTO admin_sessions(id,user_id,login_time,session_token) VALUES(2,2,now(),'SYNTHETIC-ADMIN-B')");
 let provider;fs.mkdirSync(output,{recursive:true});if(!recordOnly){
 const livekit=process.env.AEGIS_LIVEKIT_BINARY||path.join(root,'../tooling/livekit/livekit-server');assert.ok(fs.existsSync(livekit),'Verified local LiveKit binary required');fs.mkdirSync(output,{recursive:true});
 const logs=fs.openSync(path.join(output,'livekit-synthetic.log'),'w',0o600);const sf=spawn(livekit,['--dev','--bind','127.0.0.1','--node-ip','127.0.0.1','--config-body','rtc:\n  enable_loopback_candidate: true\n','--keys','devkey: '+secret],{stdio:['ignore',logs,logs]});children.push(sf);
 await wait(()=>new Promise(resolve=>{if(sf.exitCode!==null)throw Error('LOCAL_SFU_START_FAILED');const socket=require('node:net').createConnection(7880,'127.0.0.1');const done=v=>{socket.destroy();resolve(v);};socket.setTimeout(500,()=>done(false));socket.once('error',()=>done(false));socket.once('connect',()=>done(true));}),'local SFU readiness');console.log('STAGE_SFU_READY');
 const {RoomServiceClient}=require('livekit-server-sdk');class LocalRoomClient extends RoomServiceClient{constructor(_url,key,sec,opts){super('http://127.0.0.1:7880',key,sec,opts);}}
 provider={...createLiveKitProvider({env:{LIVEKIT_URL:'wss://synthetic.livekit.cloud',LIVEKIT_API_KEY:'devkey',LIVEKIT_API_SECRET:secret},Client:LocalRoomClient}),url:'ws://127.0.0.1:7880'};}else provider={};
 const pair=crypto.generateKeyPairSync('rsa',{modulusLength:3072}),entry={id:'synthetic-video',publicKey:pair.publicKey.export({type:'spki',format:'pem'}),privateKey:pair.privateKey.export({type:'pkcs8',format:'pem'}),integrityKey:crypto.randomBytes(32).toString('base64')};const keys=new Keyring([entry],entry.id),store=storage();
 const requireGuardAuth=(r,res,next)=>{if(r.headers.authorization!=='Bearer SYNTHETIC-GUARD')return res.status(401).json({code:'UNAUTHORIZED'});r.guard=guard;next();};
 const requireAuth=async(r,res,next)=>{const token=r.headers.authorization;if(!['Bearer SYNTHETIC-ADMIN','Bearer SYNTHETIC-FOREIGN','Bearer SYNTHETIC-NO-VIDEO','Bearer SYNTHETIC-PREVIEW','Bearer SYNTHETIC-ADMIN-B'].includes(token))return res.status(401).json({code:'UNAUTHORIZED'});const state=(await pool.query('SELECT is_active FROM admin_sessions WHERE id=1')).rows[0];if(!state.is_active)return res.status(401).json({code:'UNAUTHORIZED'});r.auth={...auth,...(token.endsWith('ADMIN-B')?{user_id:2,session_id:2}:{}),...(token.endsWith('FOREIGN')?{effective_company_id:2}:{}),...(token.endsWith('NO-VIDEO')?{permissions:['shift_reports.view','exports.view']}:{}),...(token.endsWith('PREVIEW')?{access_mode:'read_only'}:{})};next();};
 const app=express();app.use(cors());app.use(express.json());app.use(async(r,res,n)=>{const actor = ({'Bearer SYNTHETIC-GUARD':'guard','Bearer SYNTHETIC-ADMIN':'admin A','Bearer SYNTHETIC-ADMIN-B':'admin B'})[r.headers.authorization] || 'scope check';
 requests.push({actor,method:r.method,path:r.path,elapsedMs:Date.now()-requestStart});if(reservationGate&&r.method==='POST'&&r.path==='/guard/shift-report-video/captures'){reservationEntered=true;await reservationGate;}if(listUnavailable&&['/shift-reports/video/live','/shift-reports/video/inbox'].includes(r.path))return res.status(503).json({code:'SYNTHETIC_TELEMETRY_UNAVAILABLE'});n();});
 runtime=createShiftReportVideoRuntime({pool,requireAuth,requireGuardAuth,keysFactory:()=>keys,storageFactory:()=>store,liveFactory:()=>provider,logger:{error:code=>errors.push(code)}});app.use(runtime.router);app.get('/auth/context',requireAuth,(r,res)=>res.json({auth:{...r.auth,id:r.auth.user_id,username:'synthetic.supervisor',full_name:'Synthetic Supervisor',role:'supervisor',company_name:'Synthetic ALD',effective_company_name:'Synthetic ALD',must_change_password:false}}));app.post('/admin/heartbeat',requireAuth,(_r,res)=>res.json({status:'ok'}));app.get('/admin/active',requireAuth,(_r,res)=>res.json({admins:[]}));app.get('/guards/active',requireAuth,(_r,res)=>res.json({status:'ok',guards:[],operational:{status:'ready',guards:[],coverage:{status:'no_known_ambiguity',ambiguous_patrols:0}}}));app.get('/sites',requireAuth,(_r,res)=>res.json({status:'ok',sites:[{id:1,name:'Synthetic ALD Test Site'}]}));app.get('/guards',requireAuth,(_r,res)=>res.json({guards:[{id:1,site_id:1,full_name:'Synthetic Guard Alpha'}]}));
 app.get('/dashboard/metrics',requireAuth,(_r,res)=>res.json({activeIncidents:0,alertsToday:0,responseTime:'—',guardsOnDuty:0}));app.get('/dashboard/incident-timeline',requireAuth,(_r,res)=>res.json({status:'normal'}));app.get('/guards/live-locations',requireAuth,(_r,res)=>res.json({status:'ok',locations:[]}));app.get('/guards/shifts/history',requireAuth,(_r,res)=>res.json({status:'ok',sessions:[]}));
 app.use(createShiftReportsRouter({pool,requireAuth,requireGuardAuth,videoService:runtime.service,storage:{upload:async()=>{},remove:async()=>{},download:async()=>fs.readFileSync(path.join(output,'synthetic-photo.png')),createSignedUrl:async()=> 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZkAAA AABJRU5ErkJggg=='.replaceAll(' ','')},puppeteer:{launch:options=>puppeteer.launch({...options,executablePath:process.env.CHROMIUM_PATH||puppeteer.executablePath()})}}));const api=await listen(app),apiUrl='http://127.0.0.1:'+api.address().port;
 const guardApp=express();guardApp.get('/config.js',(_r,res)=>res.type('js').send('window.AEGIS_CONFIG={backendBase:'+JSON.stringify(apiUrl)+'};'));guardApp.use(express.static(guardRoot));const gs=await listen(guardApp),guardUrl='http://127.0.0.1:'+gs.address().port;
 const {createServer}=await import(path.join(dashboardRoot,'node_modules/vite/dist/node/index.js'));const {default:react}=await import(path.join(dashboardRoot,'node_modules/@vitejs/plugin-react/dist/index.js'));
 vite=await createServer({root:dashboardRoot,configFile:false,server:{host:'127.0.0.1',port:0},define:{'import.meta.env.VITE_API_BASE_URL':JSON.stringify(apiUrl)},plugins:[react(),{name:'synthetic-shift-video',resolveId(id){if(id==='/__video.jsx')return '\0synthetic-video';},load(id){if(id==='\0synthetic-video')return `import React from 'react';import{createRoot}from'react-dom/client';import App from '/src/App.jsx';import '/src/index.css';import '/src/App.css';createRoot(document.getElementById('root')).render(React.createElement(App));`;},configureServer(s){s.middlewares.use(async(req,res,next)=>{if(req.url!=='/__video')return next();res.setHeader('Content-Type','text/html');res.end(await s.transformIndexHtml('/__video','<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__video.jsx"></script>'));});}}]});await vite.listen();const dashboardUrl='http://127.0.0.1:'+vite.httpServer.address().port;
 const launchOptions={headless:true,executablePath:process.env.CHROMIUM_PATH||await puppeteer.executablePath(),args:['--no-sandbox','--disable-dev-shm-usage','--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows']};browser=await puppeteer.launch({...launchOptions,args:[...launchOptions.args,...(conversation?[microphoneFixture('guard-microphone',guardTone)]:[])]});
 viewerBrowser=await puppeteer.launch({...launchOptions,args:[...launchOptions.args,...(conversation?[microphoneFixture('administrator-microphone',adminTone)]:[])]});
 const secondContext=await viewerBrowser.createBrowserContext();const gp=await browser.newPage(),dp=await viewerBrowser.newPage(),dp2=await secondContext.newPage();for(const p of[gp,dp,dp2]){p.on('pageerror',e=>errors.push(e.message));await p.emulateTimezone('Europe/Athens');await p.emulateMediaFeatures([{name:'prefers-color-scheme',value:'dark'}]);await p.setRequestInterception(true);p.on('request',r=>{if(/^(data:|blob:|about:)/.test(r.url())||['127.0.0.1','localhost'].includes(new URL(r.url()).hostname))return r.continue();errors.push('EXTERNAL_REQUEST_BLOCKED');return r.abort();});}
 if(resilience)await dp.evaluateOnNewDocument(()=>{
  window.__testMicTracks=[];
  const media=navigator.mediaDevices,getUserMedia=media.getUserMedia.bind(media);
  media.getUserMedia=async constraints=>{
   const stream=await getUserMedia(constraints);
   window.__testMicTracks.push(...stream.getAudioTracks());
   return stream;
  };
 });
 for(const p of [dp,dp2])await p.evaluateOnNewDocument(()=>{window.__nyraTones=0;window.__nyraStops=0;const Native=window.AudioContext;window.AudioContext=class extends Native{createBufferSource(){const source=super.createBufferSource(),start=source.start.bind(source),stop=source.stop.bind(source);source.start=(...a)=>{window.__nyraTones++;return start(...a);};source.stop=(...a)=>{window.__nyraStops++;return stop(...a);};return source;}};});
 gp.setDefaultTimeout(15000);dp.setDefaultTimeout(15000);
 await gp.evaluateOnNewDocument(()=>{localStorage.setItem('guard_session_token','SYNTHETIC-GUARD');localStorage.setItem('aegis_guard_session',JSON.stringify({guard:{id:1,site_id:1,full_name:'Synthetic Guard Alpha',site_name:'Synthetic ALD Test Site',access_mode:'standard'},session:{id:1}}));});
 await dp.evaluateOnNewDocument(p=>{localStorage.setItem('aegis-active-menu','Shift Reports');localStorage.setItem('aegis-current-user',JSON.stringify({session_token:'SYNTHETIC-ADMIN',user:{id:1,username:'synthetic.supervisor',full_name:'Synthetic Supervisor',role:'supervisor',company_name:'Synthetic ALD',company_id:1,effective_company_id:1,access_mode:'standard',permissions:p}}));},permissions);
 await dp2.evaluateOnNewDocument(p=>{localStorage.setItem('aegis-active-menu','Sites');localStorage.setItem('aegis-current-user',JSON.stringify({session_token:'SYNTHETIC-ADMIN-B',user:{id:2,username:'synthetic.supervisor2',role:'supervisor',company_id:1,effective_company_id:1,access_mode:'standard',permissions:p}}));},permissions);
 await gp.setViewport({width:390,height:844});await dp.setViewport({width:1440,height:1000});await gp.goto(guardUrl+'/reports.html');await dp.goto(dashboardUrl+'/__video');await dp2.setViewport({width:1440,height:1000});await dp2.goto(dashboardUrl+'/__video');console.log('STAGE_UI_READY');
 await bounded(gp.waitForFunction(()=>!document.querySelector('[data-video="live"]').disabled),'CAMERA_READY');await gp.waitForFunction(()=>shiftVideoController.prepared());assert.equal(await gp.evaluate(()=>navigator.mediaDevices&&document.querySelector('[data-video="preview"]').srcObject===null),true);await gp.bringToFront();if(microphone)await gp.click('[data-video="microphone"]');await bounded(gp.click(recordOnly?'[data-video="record"]':'[data-video="live"]'),'CAMERA_CLICK');
 await bounded(gp.waitForFunction(live=>live?document.querySelector('[data-video="status"]').textContent.includes('Ζωντανή μετάδοση'):shiftVideoController.recorder?.state==='recording',{timeout:25000},!recordOnly),'CAMERA_LIVE',30000);const capture=await gp.evaluate(()=>shiftVideoController.current.id);
 if(!recordOnly){for(const page of [dp,dp2]){await page.waitForSelector('.nyra-message-live');await page.click('main h1');await page.waitForFunction(()=>window.__nyraTones>=1);}assert.equal((await pool.query('SELECT first_viewed_at FROM shift_report_video_captures WHERE id=$1',[capture])).rows[0].first_viewed_at,null);await dp.waitForSelector('.shift-video-badge.is-live',{timeout:15000});await dp.click('.shift-live-row button');await dp.waitForFunction(()=>document.querySelector('.shift-live-dialog video')?.videoWidth>0,{timeout:25000});assert.equal(await dp.$eval('.shift-live-dialog video',v=>v.srcObject.getAudioTracks().length),0);await wait(async()=>Boolean((await pool.query('SELECT first_viewed_at FROM shift_report_video_captures WHERE id=$1',[capture])).rows[0].first_viewed_at),'actual frame receipt persisted',10000);await dp2.waitForFunction(()=>window.__nyraStops>0,{timeout:5000});await dp2.waitForFunction(()=>document.querySelector('.nyra-message')?.textContent.includes('Προβλήθηκε'),{timeout:5000});checks.push('Two actual authorized Dashboard sessions on different pages: unmodified WAV starts, real SFU frame receipt persists, commit hint stops other user ringtone');await dp.screenshot({path:path.join(output,'dashboard-live-1440.png'),fullPage:true});console.log('STAGE_LIVE_FRAMES');checks.push(microphone?'Actual WebRTC frames and optional Guard audio: real local SFU, draft visible before submission':'Actual WebRTC camera-only frames: real local SFU, draft visible before report submission');}

 if(conversation){
  if(microphone){
   await dp.waitForSelector('.shift-live-dialog audio');
   await dp.waitForFunction(()=>document.querySelector('.shift-live-dialog audio')?.srcObject?.getAudioTracks().length===1);
   assert.equal(await receivedAudio(dp,'.shift-live-dialog audio'),true,'decoded Guard audio samples reach supervisor');
  }
  await dp.waitForFunction(()=>document.querySelector('.shift-live-dialog')?.textContent.includes('Η συνομιλία καταγράφεται'));
  await dp.click('.shift-live-dialog button[aria-pressed]');
  await dp.waitForSelector('.shift-live-dialog button[aria-pressed="true"]');
  await dp.waitForFunction(()=>document.querySelector('.shift-live-dialog')?.textContent.includes('Η φωνή σας καταγράφεται'));
  await gp.waitForFunction(()=>shiftVideoController.remoteVoiceTrack&&document.querySelector('[data-video="audio-status"]').textContent.includes('Καταγράφεται η φωνή του διαχειριστή'),{timeout:10000});
  assert.equal(await receivedAudio(gp,'[data-video="voice-audio"]'),true,'decoded supervisor audio samples reach Guard');
  if(microphone){
   assert.equal(await gp.evaluate(()=>shiftVideoController.stream.getAudioTracks()[0].enabled),true,'Guard recorder microphone stays enabled');
   assert.equal(await receivedAudio(dp,'.shift-live-dialog audio'),true,'Guard microphone remains audible live during supervisor speech');
  }
  assert.equal(await gp.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await gp.waitForFunction(()=>document.querySelector('[data-video="speaker"]').textContent.includes('Synthetic Supervisor'),{timeout:10000});
  await gp.screenshot({path:path.join(output,'guard-supervisor-voice-390.png'),fullPage:true});
  await dp.screenshot({path:path.join(output,'dashboard-voice-floor-1440.png'),fullPage:true});
  if(resilience){
   console.log('STAGE_ACTIVE_CONVERSATION_OFFLINE');
   const oldBytes=await gp.evaluate(()=>shiftVideoController.activeRecord.bytes);
   await gp.setOfflineMode(true);
   await gp.evaluate(()=>dispatchEvent(new Event('offline')));
   await gp.waitForFunction(()=>shiftVideoController.networkGap&&shiftVideoController.recorder?.state==='recording');
   await gp.waitForFunction(bytes=>shiftVideoController.activeRecord.bytes>bytes,{timeout:15000},oldBytes);
   await dp.waitForFunction(()=>window.__testMicTracks[0]?.readyState==='ended'&&document.querySelector('.shift-live-dialog button[aria-pressed="false"]')?.disabled,{timeout:22000});
   await wait(async()=>!(await pool.query('SELECT voice_lease_id FROM shift_report_video_captures WHERE id=$1',[capture])).rows[0].voice_lease_id,'offline floor revoked',22000);
   await gp.setOfflineMode(false);
   await gp.evaluate(()=>dispatchEvent(new Event('online')));
   await dp.waitForFunction(()=>{const mic=document.querySelector('.shift-live-dialog button[aria-pressed="false"]');return mic&&!mic.disabled;},{timeout:22000});
   assert.equal(await dp.evaluate(()=>window.__testMicTracks.length),1,'No automatic microphone activation after reconnect');
   await dp.click('.shift-live-dialog button[aria-pressed="false"]');
   await dp.waitForSelector('.shift-live-dialog button[aria-pressed="true"]');
   await gp.waitForFunction(()=>Boolean(shiftVideoController.remoteVoiceTrack));
   const restored=await pool.query('SELECT audio_interruptions FROM shift_report_video_captures WHERE id=$1',[capture]);
   assert.ok(restored.rows[0].audio_interruptions.some(gap=>gap.reason==='NETWORK'&&gap.end_ms>gap.start_ms));
   checks.push('Network interruption during simultaneous speech: local recorder keeps writing, administrator microphone ends, talk returns with explicit activation and a persisted gap');
  }
  const secondViewerAction = await dp2.waitForSelector('.nyra-message-live .nyra-view');
  await secondViewerAction.click();await dp2.waitForFunction(()=>document.querySelector('.shift-live-dialog video')?.videoWidth>0);
  await dp2.click('.shift-live-dialog button[aria-pressed]');await dp2.waitForFunction(()=>document.querySelector('.shift-live-dialog')?.textContent.includes('Άλλος διαχειριστής'));
  assert.equal((await pool.query('SELECT voice_user_id FROM shift_report_video_captures WHERE id=$1',[capture])).rows[0].voice_user_id,1);
  await dp.click('.shift-live-dialog button[aria-pressed="true"]');await gp.waitForFunction(()=>!shiftVideoController.remoteVoiceTrack);
  await dp2.click('.shift-live-dialog button[aria-pressed]');await dp2.waitForSelector('.shift-live-dialog button[aria-pressed="true"]');
  await gp.waitForFunction(()=>document.querySelector('[data-video="speaker"]').textContent.includes('Second Synthetic Supervisor'),{timeout:10000});
  await dp2.click('.shift-live-dialog .shift-video-heading button');await wait(async()=>!(await pool.query('SELECT voice_lease_id FROM shift_report_video_captures WHERE id=$1',[capture])).rows[0].voice_lease_id,'speaker floor released on leave');
  assert.equal(await gp.evaluate(()=>shiftVideoController.recorder.state),'recording');assert.equal(await dp.$eval('.shift-live-dialog video',v=>v.videoWidth>0),true);
  checks.push('LiveKit audio, recording notices, explicit administrator microphone, exclusive speaker handoff and uninterrupted Guard video');
 }
 // The second Dashboard has completed its multi-user checks. Later steps only use the primary viewer.
 await secondContext.close();
 let continuationId;
 if(resilience){
  console.log('STAGE_MIXER_FAILURE');
  await dp.waitForSelector('.shift-live-dialog button[aria-pressed="false"]:enabled',{timeout:15000});
  await dp.click('.shift-live-dialog button[aria-pressed="false"]');
  await dp.waitForSelector('.shift-live-dialog button[aria-pressed="true"]');
  await gp.waitForFunction(()=>Boolean(shiftVideoController.remoteVoiceTrack));
  const before=await dp.$eval('.shift-live-dialog video',v=>v.currentTime);
  await gp.evaluate(()=>shiftVideoController.conversationAudio.context.close());
  await gp.waitForFunction(()=>shiftVideoController.audioFailed&&shiftVideoController.activeRecord.parentCaptureId&&shiftVideoController.activeRecord.bytes>0);
  continuationId=await gp.evaluate(()=>shiftVideoController.activeRecord.id);
  await dp.waitForFunction(()=>document.querySelector('.shift-live-dialog')?.textContent.includes('Αστοχία καταγραφής ήχου')&&window.__testMicTracks.at(-1)?.readyState==='ended');
  await dp.waitForFunction(time=>document.querySelector('.shift-live-dialog video')?.currentTime>time+0.5,{timeout:6000},before);
  assert.equal((await pool.query('SELECT connection_state,voice_lease_id,voice_recording_ready FROM shift_report_video_captures WHERE id=$1',[capture])).rows[0].voice_recording_ready,false);
  assert.equal(await gp.evaluate(()=>shiftVideoController.recorder.state),'recording');
  checks.push('Forced Web Audio context failure keeps live camera frames and a video-only continuation while rejecting talk on the original room');
 }
 assert.equal(await gp.evaluate(()=>shiftVideoController.stream.getAudioTracks().length),microphone?1:0);await gp.screenshot({path:path.join(output,recordOnly?'guard-recording-390.png':'guard-live-390.png'),fullPage:true});
 console.log('STAGE_RECORDING');const before=await gp.evaluate(()=>shiftVideoController.activeRecord.bytes);await gp.setOfflineMode(true);await gp.evaluate(()=>dispatchEvent(new Event('offline')));await gp.waitForFunction(()=>document.querySelector('[data-video="status"]').textContent.includes('Εγγραφή στη συσκευή · εκτός μετάδοσης'));try{
  await wait(async()=>await gp.evaluate(n=>shiftVideoController.activeRecord.bytes>n,before),'offline recorder continues');
 }catch(error){
  const recorder=await gp.evaluate(()=>{
   const c=shiftVideoController;
   return {state:c.recorder?.state,mixer:c.conversationAudio?.context.state,
    camera:c.stream?.getVideoTracks().map(t=>({state:t.readyState,muted:t.muted})),
    recording:c.jobs.get(c.current?.id)?.recording,status:c.node('status').textContent};
  });
  throw Error(error.message+' '+JSON.stringify(recorder),{cause:error});
 }
 if(!recordOnly)await dp.waitForFunction(()=>document.querySelector('.shift-live-dialog')?.textContent.includes('Εκτός μετάδοσης'),{timeout:25000});await gp.click('[data-video="stop"]');await gp.waitForFunction(()=>!shiftVideoController.recorder,{timeout:10000});const localChunks=await gp.evaluate(async()=>{const r=(await shiftVideoController.queue.list()).find(item=>item.id===shiftVideoController.current.id),parts=await shiftVideoController.queue.chunks(r.id);return{chunks:parts.length,cipher:parts.every(c=>c.cipher instanceof ArrayBuffer&&!('blob'in c)&&!('key'in c)),recording:r.recording};});assert.ok(localChunks.chunks>0&&localChunks.cipher&&!localChunks.recording);checks.push('Network interruption: visible off-air, recorder continues, encrypted IndexedDB chunks, clear stopped state');
 if(!recordOnly)await dp.click('.shift-live-dialog button');uploadBlocked=true;await gp.setOfflineMode(false);await gp.evaluate(()=>dispatchEvent(new Event('online')));const photo=path.join(output,'synthetic-photo.png');execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=160x120','-frames:v','1','-y',photo],{timeout:10000});const fileInput=await gp.$('#galleryInput');await fileInput.uploadFile(photo);await gp.waitForSelector('#previews .preview');await gp.type('#message','Synthetic ALD live video observation. No real incident or dispatch.');await gp.click('#submitBtn');await gp.waitForFunction(()=>document.querySelector('#feedback').textContent.includes('καταχωρίστηκε επιτυχώς'),{timeout:15000});const report=(await pool.query('SELECT id FROM guard_shift_reports ORDER BY id DESC LIMIT 1')).rows[0];assert.ok(report);assert.equal((await pool.query('SELECT count(*)::int n FROM guard_shift_report_attachments WHERE report_id=$1',[report.id])).rows[0].n,1);await dp.waitForSelector('.shift-report-row',{timeout:5000});await dp.click('.shift-report-row');await dp.waitForFunction(()=>document.querySelector('.shift-stored-video')?.textContent.includes('Βίντεο σε αναμονή'));await dp.$eval('.shift-stored-video',e=>e.scrollIntoView({block:'center'}));await dp.screenshot({path:path.join(output,'dashboard-video-pending.png'),fullPage:true});
 console.log('STAGE_REPORT_PENDING');uploadBlocked=false;await gp.evaluate(()=>shiftVideoController.resume());await wait(async()=>{const c=(await pool.query('SELECT storage_state FROM shift_report_video_captures WHERE id=$1',[capture])).rows[0];if(c.storage_state!=='READY')return false;
 if(!resilience)return true;
 return (await pool.query('SELECT storage_state FROM shift_report_video_captures WHERE id=$1',[continuationId])).rows[0].storage_state==='READY';
 },'upload + native ffprobe verification',20000);await dp.waitForFunction(()=>document.querySelector('.shift-stored-video')?.textContent.includes('Αναπαραγωγή βίντεο'),{timeout:15000});await dp.click('.shift-stored-video button');await dp.waitForFunction(()=>document.querySelector('.shift-stored-video video')?.videoWidth>0,{timeout:15000});await dp.$eval('.shift-stored-video video',v=>v.play());await dp.waitForFunction(()=>document.querySelector('.shift-stored-video video')?.currentTime>0.2);assert.equal((await pool.query('SELECT count(*)::int n FROM shift_report_video_captures WHERE report_id=$1',[report.id])).rows[0].n,resilience?2:1);await gp.evaluate(()=>shiftVideoController.resume());assert.equal(store.objects.size,resilience?2:1);const metadata=(await pool.query('SELECT * FROM shift_report_video_captures WHERE id=$1',[capture])).rows[0];assert.equal(new Date(metadata.expires_at)-new Date(metadata.ready_at),86400000);assert.equal(metadata.has_audio,microphone||conversation);const downloaded=await fetch(apiUrl+'/shift-reports/'+report.id+'/video/content?capture_id='+capture+'&disposition=attachment',{headers:{Authorization:'Bearer SYNTHETIC-ADMIN'}});assert.equal(downloaded.status,200);assert.ok(downloaded.headers.get('content-disposition').startsWith('attachment;'));const media=Buffer.from(await downloaded.arrayBuffer());assert.equal(crypto.createHash('sha256').update(media).digest('hex'),metadata.file_sha256);
 if(conversation){verifyConversationFile(media,metadata.mime_type);checks.push(microphone?'Downloaded A/V has aligned timestamps and both simultaneous voices':'Downloaded A/V has aligned timestamps and administrator voice with Guard microphone off');}
  if(resilience){
  const continuation=(await pool.query('SELECT * FROM shift_report_video_captures WHERE id=$1',[continuationId])).rows[0];
  assert.equal(continuation.report_id,report.id);assert.equal(continuation.storage_state,'READY');assert.equal(continuation.has_audio,false);
  assert.equal(new Date(continuation.expires_at)-new Date(continuation.ready_at),86400000);
  assert.ok(metadata.audio_interruptions.some(gap=>gap.reason==='MIXER'&&gap.end_ms>gap.start_ms));
  await dp.waitForFunction(()=>document.querySelector('.shift-stored-video')?.textContent.includes('Κενά καταγραφής συνομιλίας')&&document.querySelector('.shift-stored-video')?.textContent.includes('Αστοχία μίξης ήχου'));
  const other=await fetch(apiUrl+'/shift-reports/'+report.id+'/video/content?capture_id='+continuationId+'&disposition=attachment',{headers:{Authorization:'Bearer SYNTHETIC-ADMIN'}});
  assert.equal(other.status,200);const payload=Buffer.from(await other.arrayBuffer());
  assert.equal(crypto.createHash('sha256').update(payload).digest('hex'),continuation.file_sha256);
  const file=path.join(output,'synthetic-video-continuation');
  fs.writeFileSync(file,payload);
  execFileSync('ffmpeg',['-v','error','-i',file,'-map','0:v:0','-f','null','-']);
  await dp.waitForFunction(()=>document.querySelectorAll('.shift-stored-video button').length>=3);
  const sections=await dp.$$('.shift-stored-video');
  for(const section of sections){
   if(await section.$('video'))continue;
   await (await section.$('button')).click();
   await dp.waitForFunction(()=>[...document.querySelectorAll('.shift-stored-video video')].filter(v=>v.videoWidth>0).length===2);
  }
  checks.push('Both report segments pass stored SHA-256, playback and download; the report records the two interruption intervals');
 }
 const pdf=await fetch(apiUrl+'/shift-reports/'+report.id+'/report/pdf',{headers:{Authorization:'Bearer SYNTHETIC-ADMIN'}});assert.equal(pdf.status,200);fs.writeFileSync(path.join(output,'synthetic-video-report.pdf'),Buffer.from(await pdf.arrayBuffer()));console.log('STAGE_PLAYBACK');checks.push('Text report submitted while storage failed; resumed authenticated upload yields one linked playable genuine recording');
 for(const [w,h]of[[320,800],[360,800],[390,844],[430,932]]){await gp.setViewport({width:w,height:h});assert.equal(await gp.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);if(w===390)await gp.screenshot({path:path.join(output,'guard-pending-390.png'),fullPage:true});}for(const [w,h]of[[390,844],[1440,1000]]){await dp.setViewport({width:w,height:h});assert.equal(await dp.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await dp.$eval('.shift-stored-video',e=>e.scrollIntoView({block:'center'}));await dp.screenshot({path:path.join(output,'dashboard-playback-'+w+'.png'),fullPage:true});}
  console.log('STAGE_ALREADY_OFFLINE_START');await gp.waitForFunction(()=>shiftVideoController.prepared());const requestsBeforeOffline=requests.length;uploadBlocked=true;await gp.setOfflineMode(true);await gp.evaluate(()=>dispatchEvent(new Event('offline')));await gp.click('[data-video="record"]');await gp.waitForFunction(()=>shiftVideoController.recorder?.state==='recording');const offlineCapture=await gp.evaluate(()=>shiftVideoController.current.id);await gp.waitForFunction(()=>shiftVideoController.jobs.get(shiftVideoController.current.id).bytes>0);assert.equal(await gp.evaluate(()=>shiftVideoController.stream.getAudioTracks().length),0);assert.match(await gp.$eval('[data-video="status"]',e=>e.textContent),/εκτός μετάδοσης/);assert.equal(requests.slice(requestsBeforeOffline).filter(r=>r.path.startsWith('/guard/shift-report-video')).length,0,'Already-offline start/recording must issue no API request');await gp.screenshot({path:path.join(output,'guard-already-offline-390.png'),fullPage:true});await gp.click('[data-video="stop"]');await gp.waitForFunction(()=>!shiftVideoController.recorder);assert.equal(await gp.evaluate(async id=>{const chunks=await shiftVideoController.queue.chunks(id);return chunks.length>0&&chunks.every(c=>c.cipher instanceof ArrayBuffer&&!('key'in c)&&!('blob'in c));},offlineCapture),true);
 await gp.setOfflineMode(false);await gp.evaluate(()=>dispatchEvent(new Event('online')));await fileInput.uploadFile(photo);await gp.waitForSelector('#previews .preview');await gp.type('#message','Synthetic video started while already offline; independent text and photo.');await gp.click('#submitBtn');await gp.waitForFunction(()=>document.querySelector('#feedback').textContent.includes('καταχωρίστηκε επιτυχώς'));const offlineReport=(await pool.query('SELECT id FROM guard_shift_reports ORDER BY id DESC LIMIT 1')).rows[0];assert.notEqual(offlineReport.id,report.id);assert.equal((await pool.query('SELECT count(*)::int n FROM guard_shift_report_attachments WHERE report_id=$1',[offlineReport.id])).rows[0].n,1);assert.equal((await pool.query('SELECT storage_state FROM shift_report_video_captures WHERE id=$1',[offlineCapture])).rows[0].storage_state!=='READY',true);uploadBlocked=false;await gp.evaluate(()=>shiftVideoController.resume());await wait(async()=>((await pool.query('SELECT storage_state FROM shift_report_video_captures WHERE id=$1',[offlineCapture])).rows[0].storage_state==='READY'),'already-offline recording uploaded',20000);await gp.evaluate(async()=>{await shiftVideoController.resume();await shiftVideoController.resume();});const offlineRows=(await pool.query('SELECT company_id,site_id,guard_id,session_id,report_id FROM shift_report_video_captures WHERE id=$1',[offlineCapture])).rows;assert.equal(offlineRows.length,1);assert.deepEqual(offlineRows[0],{company_id:1,site_id:1,guard_id:1,session_id:1,report_id:offlineReport.id});assert.equal(store.objects.size,resilience?3:2);await dp.reload();await dp.waitForSelector('.shift-report-row');await dp.click('.shift-report-row');await dp.waitForFunction(()=>document.querySelector('.shift-stored-video')?.textContent.includes('Αναπαραγωγή βίντεο'));await dp.click('.shift-stored-video button');await dp.waitForFunction(()=>document.querySelector('.shift-stored-video video')?.videoWidth>0);await dp.screenshot({path:path.join(output,'dashboard-offline-recording-playback.png'),fullPage:true});checks.push('Already-offline start: authenticated preparation, zero capture API calls at start, camera-only recording, encrypted device chunks, independent text/photo submit, two retries produce exactly one playable video in the original company/site/guard/session/report');
 console.log('STAGE_OFFLINE_SCOPE_REJECTION');for(const scope of ['company','guard','shift']){
  await gp.waitForFunction(()=>shiftVideoController.prepared());const originalSession=await gp.evaluate(()=>localStorage.getItem('aegis_guard_session'));await gp.setOfflineMode(true);await gp.evaluate(kind=>{const s=JSON.parse(localStorage.getItem('aegis_guard_session'));if(kind==='company')s.guard.company_id=2;if(kind==='guard')s.guard.id=99;if(kind==='shift')s.session.id=99;localStorage.setItem('aegis_guard_session',JSON.stringify(s));},scope);await gp.click('[data-video="record"]');await gp.waitForFunction(()=>document.querySelector('[data-video="status"]').textContent.includes('Δεν υπάρχει έγκυρη προετοιμασία'));assert.equal(await gp.evaluate(()=>shiftVideoController.stream===null&&shiftVideoController.recorder===null),true);await gp.evaluate(value=>localStorage.setItem('aegis_guard_session',value),originalSession);await gp.setOfflineMode(false);await gp.evaluate(()=>dispatchEvent(new Event('online')));
 }checks.push('Actual Guard page rejects offline preparation after company, guard or shift changes without opening the camera');await gp.waitForFunction(()=>shiftVideoController.prepared());await gp.evaluate(()=>{shiftVideoController.preparation=null;shiftVideoController.preparationClientId=crypto.randomUUID();});
 let releaseReservation;reservationGate=new Promise(r=>releaseReservation=r);await gp.click('[data-video="record"]');await wait(()=>reservationEntered,'pending capture reservation');await gp.type('#message','Synthetic text submitted while camera start is pending.');await gp.click('#submitBtn');await gp.waitForFunction(()=>document.querySelector('#feedback').textContent.includes('καταχωρίστηκε επιτυχώς'),{timeout:10000});releaseReservation();reservationGate=null;await gp.waitForFunction(()=>!shiftVideoController.starting);assert.equal(await gp.evaluate(()=>shiftVideoController.current===null&&shiftVideoController.recorder===null&&shiftVideoController.stream===null),true);assert.equal((await pool.query('SELECT count(*)::int n FROM guard_shift_reports')).rows[0].n,3);assert.equal((await pool.query('SELECT count(*)::int n FROM shift_report_video_captures WHERE report_id IS NOT NULL')).rows[0].n,resilience?3:2);checks.push('Submitting during pending camera reservation cancels late camera startup; no video is bound to another report');
 for(const token of['SYNTHETIC-FOREIGN','SYNTHETIC-NO-VIDEO','SYNTHETIC-PREVIEW','EXPIRED'])for(const endpoint of['/shift-reports/video/captures/'+capture+'/live-access','/shift-reports/'+report.id+'/video/content']){const r=await fetch(apiUrl+endpoint,{method:endpoint.endsWith('live-access')?'POST':'GET',headers:{Authorization:'Bearer '+token}});assert.ok([401,403,404].includes(r.status),token+' '+endpoint+' '+r.status);}checks.push('Separate live and playback reject foreign tenant, missing permission, Preview Access and expired session');
 listUnavailable=true;await dp.waitForFunction(()=>document.querySelector('.shift-live-section')?.textContent.includes('Η κατάσταση μετάδοσης δεν είναι επιβεβαιωμένη.'),{timeout:10000});assert.equal(await dp.$('.shift-video-badge.is-live'),null);if(recordOnly)assert.doesNotMatch(await dp.$eval('.shift-live-section',e=>e.textContent),/Δεν υπάρχει ενεργή ζωντανή λήψη/);listUnavailable=false;checks.push('Unavailable telemetry is Unknown, never confirmed Live or a confirmed empty list');
 await pool.query('UPDATE admin_sessions SET is_active=false WHERE id=1');await dp.waitForFunction(()=>!document.querySelector('.shift-stored-video video'),{timeout:10000});checks.push('Playback is cleared after session revocation; no cached media remains visible');
 const leaseClosures = requests.filter(r => r.method === 'DELETE' && /^\/shift-reports\/video\/leases\/[^/]+$/.test(r.path));
 assert.equal(new Set(leaseClosures.map(r => r.actor + ' ' + r.path)).size, leaseClosures.length, 'Viewer leases close once');
 const profile=requestProfile();
 fs.writeFileSync(path.join(output,'requests.json'),JSON.stringify({total:requests.length,profile,requests},null,2));
 console.log('SHIFT_VIDEO_REQUEST_PROFILE '+JSON.stringify({total:requests.length,profile}));
 assert.deepEqual(errors,[]);assert.ok(requests.length<450,'Unexpected repeated requests: '+requests.length);assert.ok(requests.every(r=>!/(alert|panic|sms|voice|openai|push)/i.test(r.path)));fs.writeFileSync(path.join(output,'acceptance.json'),JSON.stringify({pass:true,recordOnly,microphone,sourceHeads:{backend:execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),guard:execFileSync('git',['-C',guardRoot,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),dashboard:execFileSync('git',['-C',dashboardRoot,'rev-parse','HEAD'],{encoding:'utf8'}).trim()},webRtcVerified:!recordOnly,checks,chromium:await browser.version(),syntheticOnly:true,externalProviderCalls:0,physicalPhoneAcceptance:'PENDING_OWNER_ALD',requests:requests.length},null,2));console.log('SHIFT_VIDEO_BROWSER_PASS '+JSON.stringify(checks));
}
main().catch(e=>{console.error(e.stack);fs.mkdirSync(output,{recursive:true});fs.writeFileSync(path.join(output,'failure.json'),JSON.stringify({stage,error:e.message,errors,profile:requestProfile(),requests:requests.slice(-25)},null,2));process.exitCode=1;}).finally(async()=>{await runtime?.stop();await Promise.race([browser?.close().catch(()=>{}),new Promise(r=>setTimeout(r,5000))]);browser?.process()?.kill('SIGTERM');await Promise.race([viewerBrowser?.close().catch(()=>{}),new Promise(r=>setTimeout(r,5000))]);viewerBrowser?.process()?.kill('SIGTERM');await vite?.close().catch(()=>{});for(const s of servers)await new Promise(r=>{s.closeAllConnections();s.close(r);});for(const p of children){p.kill('SIGTERM');}await pool?.end();if(database)await adminPool?.query('DROP DATABASE '+database).catch(()=>{});await adminPool?.end();});
