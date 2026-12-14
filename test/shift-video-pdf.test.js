'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),express=require('express');
const {createShiftReportsRouter}=require('../reports/shift-reports');
test('existing PDF export remains available without video permission; authorized metadata is bounded and sanitized',async()=>{
 let allowVideo=false,reads=0,html='';const row={id:1,company_id:1,report_number:'SR-SYNTHETIC-1',company_name:'Synthetic Company',site_name:'Synthetic Site',guard_name:'Synthetic Guard',message:'Existing text report',status:'NEW',category:'OBSERVATION',priority:'NORMAL'};
 const pool={query:async(sql,values)=>{if(sql.trim().startsWith('SELECT storage_path'))return{rows:[]};assert.equal(Number(values[0]),1);assert.equal(Number(values[1]),1);return{rows:[row]};}};
 const app=express();app.use(createShiftReportsRouter({pool,requireAuth:(r,_s,n)=>{r.auth={user_id:1,company_id:1,effective_company_id:1,access_mode:'standard',permissions:['shift_reports.view','exports.view',...(allowVideo?['shift_reports.video_view']:[])]};n();},requireGuardAuth:(_r,_s,n)=>n(),storage:{},videoService:{metadataAll:async()=>{reads++;return[{mode:'LIVE',video_ready_at:null,expires_at:null,duration_seconds:null,has_audio:null,availability:'PENDING',retention_version:2,storage_path:'SECRET_STORAGE_PATH',token:'SECRET_TOKEN'}];}},puppeteer:{launch:async()=>({newPage:async()=>({setContent:async h=>{html=h;},pdf:async()=>Buffer.from('%PDF-synthetic')}),close:async()=>{}})}}));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const url='http://127.0.0.1:'+server.address().port+'/shift-reports/1/report/pdf';
 try{let response=await fetch(url);assert.equal(response.status,200);assert.equal(reads,0);assert.ok(!html.includes('Video Attachment'));assert.ok(html.includes('Existing text report'));
 allowVideo=true;response=await fetch(url);assert.equal(response.status,200);assert.equal(reads,1);assert.ok(html.includes('Video Attachment'));assert.ok(html.includes('Unknown'));assert.ok(!html.includes('SECRET_STORAGE_PATH')&&!html.includes('SECRET_TOKEN'));}finally{await new Promise(r=>server.close(r));}
});
