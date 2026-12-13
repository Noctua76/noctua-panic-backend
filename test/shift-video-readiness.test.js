'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../scripts/shift-video-readiness.cjs'),'utf8');
async function readiness(failure){
 const output=[],queries=[],state={env:{},exitCode:0};let released=false,ended=false;
 const reject=step=>{if(failure===step)throw Object.assign(Error('sensitive synthetic provider detail'),{code:'untrusted_provider_code'});};
 const modules={
  pg:{Pool:class{async connect(){return{query:async sql=>{queries.push(sql);reject('database');return{rows:[{ok:failure!=='migration'}]};},release(){released=true;}};}async end(){ended=true;}}},
  '../security/database-tls':{runtimeDatabaseOptions:()=>({})},
  '../storage/supabase-storage':{createSupabaseShiftVideoStorage:()=>({assertReady:async()=>reject('privateStorage')})},
  '../reports/video/livekit':{createLiveKitProvider:()=>({readiness:async()=>reject('livekit')})},
  '../questionnaire/crypto':{Keyring:{fromEnvironment:()=>({seal:()=>({}),open:()=>({synthetic:failure!=='keyCustody'})})}},
  'node:child_process':{execFileSync:(file,args,options)=>{assert.equal(file,'ffprobe');assert.deepEqual(Array.from(args),['-version']);assert.equal(options.timeout,5000);reject('mediaValidator');}}
 };
 await vm.runInNewContext(source,{require:id=>{assert.ok(modules[id],'Unexpected dependency '+id);return modules[id];},process:state,console:{log:text=>output.push(JSON.parse(text))}});
 assert.equal(output.length,1);assert.equal(output[0].productionMutations,false);assert.equal(ended,true);if(failure!=='database'){assert.equal(released,true);assert.equal(queries[0],'BEGIN READ ONLY');assert.equal(queries.at(-1),'COMMIT');}
 assert.ok(!JSON.stringify(output).includes('sensitive'));return{code:state.exitCode,result:output[0]};
}
test('readiness exits zero only after all five required checks pass',async()=>{const r=await readiness();assert.equal(r.code,0);for(const n of ['migration','privateStorage','livekit','keyCustody','mediaValidator'])assert.equal(r.result[n],true);});
for(const name of ['migration','privateStorage','livekit','keyCustody','mediaValidator','database'])test('readiness fails closed: '+name,async()=>{const r=await readiness(name);assert.notEqual(r.code,0);assert.ok(r.result.safeErrorCode);if(name==='migration'){assert.equal(r.result.migration,false);for(const other of ['privateStorage','livekit','keyCustody','mediaValidator'])assert.equal(r.result[other],true);}});
