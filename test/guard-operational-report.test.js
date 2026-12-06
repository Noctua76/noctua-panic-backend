const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {exportAllowed,reportHtml,secureRenderer}=require('../reports/guard-operational-report');
const {sendPdf}=require('../reports/shift-reports');
const {buildHistoryQuery}=require('../operations/guard-operational-routes');
const data=()=>({company:{id:1,name:'Synthetic Company',timezone:'Europe/Athens'},generatedAt:'2026-12-06T19:00:00Z',runtime:{last_success_at:'2026-12-06T18:59:50Z'},filters:{guard:'Synthetic'},technical:true,rows:[{id:1,guard_name:'Synthetic <script>alert(1)</script>',site_name:'North & West',severity:'attention',operational_state:'attention',description:'Patrol overdue',reason_code:'PATROL_OVERDUE',source_type:'patrol',source_key:'synthetic:1',source_started_at:'2026-12-06T17:00:00Z',started_at:'2026-12-06T17:05:00Z',ended_at:null,source_ended_at:null}],actions:[{id:1,history_id:1,action:'note',actor_name:'Synthetic Admin',note:'First line\nSecond line <img src=https://external.invalid/test>',at:'2026-12-06T18:00:00Z'}]});
test('export requires explicit export permission and rejects read-only preview/context',()=>{
 assert.equal(!!exportAllowed({permissions:['guards.view']}),false);assert.equal(!!exportAllowed({permissions:['exports.view']}),true);
 assert.equal(exportAllowed({is_system_owner:true,access_mode:'read_only'}),false);assert.equal(exportAllowed({permissions:['exports.view'],tenant_context_active:true,tenant_context_can_mutate:false}),false);
});
test('report query ignores page/cursor/tenant overrides, retains authorized filters and bounded source lookup',()=>{
 const b=buildHistoryQuery({limit:'1',cursor:'not-a-page',company_id:'2',guard:'Synthetic',state:'completed'},1,{limit:50,ignoreCursor:true,withActions:false});
 assert.deepEqual(b.params,[1,'Synthetic',51]);assert.match(b.sql,/h.company_id=\$1/);assert.match(b.sql,/h.ended_at IS NOT NULL/);assert.doesNotMatch(b.sql,/COUNT\(\*\)>20/);assert.throws(()=>buildHistoryQuery({from:'bad'},1),/INVALID_UTC_RANGE/);
});
test('A4 report preserves Unknown, escapes all content, distinguishes source time and active-at-generation state',()=>{
 const html=reportHtml(data());assert.match(html,/ACTIVE assessment at report generation/);assert.match(html,/Unknown/);assert.match(html,/Backend assessment measures observation, not event duration/);assert.match(html,/Technical Details/);assert.match(html,/&lt;script&gt;/);assert.match(html,/&lt;img src=/);assert.doesNotMatch(html,/<script>|<img src=https/);assert.match(html,/First line\nSecond line/);
 const d=data();d.technical=false;assert.doesNotMatch(reportHtml(d),/<h2>Technical Details/);
});
test('actual Chromium creates bounded print-ready A4 PDF through existing platform renderer',{skip:!process.env.CHROMIUM_PATH,timeout:45000},async()=>{
 const puppeteer=require('puppeteer'),renderer=secureRenderer({launch:options=>puppeteer.launch({...options,executablePath:process.env.CHROMIUM_PATH,args:[...options.args,'--disable-dev-shm-usage']})});
 let pdf;const headers={};const res={setHeader:(k,v)=>headers[k]=v,send:b=>{pdf=Buffer.from(b);}};
 await sendPdf(res,renderer,reportHtml(data()),'Synthetic-Guard-Operational.pdf','inline');assert.equal(pdf.subarray(0,5).toString(),'%PDF-');assert.ok(pdf.length>3000);assert.match(pdf.toString('latin1'),/\/MediaBox \[0 0 (?:595|841)/);assert.equal(headers['Content-Type'],'application/pdf');assert.match(headers['Content-Disposition'],/^inline/);
 if(process.env.AEGIS_OPERATIONAL_PDF_SAMPLE)fs.writeFileSync(process.env.AEGIS_OPERATIONAL_PDF_SAMPLE,pdf);
});
