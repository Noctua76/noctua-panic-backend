const test=require('node:test');
const assert=require('node:assert/strict');
const {analyticsScope,analyticsRoute}=require('../operations/site-analytics-access');
const {reportHtml,registerSiteAnalyticsReportRoutes}=require('../reports/site-analytics-report');
const auth={effective_company_id:7,permissions:['analytics.view','exports.view'],access_mode:'standard'};
const request=(overrides={})=>({auth,params:{siteId:'3'},query:{days:'7'},...overrides});
function response(){return {code:200,headers:{},set(k,v){this.headers[k]=v;return this;},status(v){this.code=v;return this;},json(v){this.body=v;return this;}};}

test('analytics scope uses authenticated effective company and strict bounded period',()=>{
 assert.deepEqual(analyticsScope(request({query:{days:'7',company_id:'99'}})),{companyId:7,siteId:3,days:7});
 for(const req of [request({auth:{...auth,effective_company_id:null}}),request({auth:{...auth,permissions:['exports.view']}}),request({auth:{...auth,permissions:'analytics.view'}}),request({params:{siteId:'3e0'}}),request({query:{days:['7']}}),request({query:{days:'365'}})])assert.throws(()=>analyticsScope(req));
});
test('unauthorized analytics never calls loader; authorized request passes only scoped identifiers',async()=>{
 let calls=[];const route=analyticsRoute({},async(...args)=>{calls.push(args);return {status:'ok'};});
 let res=response();await route(request({auth:{...auth,permissions:[]}}),res);assert.equal(res.code,403);assert.equal(calls.length,0);
 res=response();await route(request(),res);assert.equal(res.code,200);assert.deepEqual(calls[0].slice(1),[7,3,7]);assert.equal(res.headers['Cache-Control'],'private, no-store');
});
test('PDF denies preview/read-only and missing export authorization before DB work',async()=>{
 let handler;registerSiteAnalyticsReportRoutes({app:{get(_path,_auth,fn){handler=fn;}},pool:{},requireAuth:()=>{}});
 for(const a of [{...auth,permissions:['analytics.view']},{...auth,access_mode:'read_only'},{...auth,tenant_context_active:true,tenant_context_can_mutate:false}]){const res=response();await handler(request({auth:a}),res);assert.equal(res.code,403);assert.equal(res.body.code,'EXPORT_NOT_ALLOWED');}
});
test('PDF escapes site/date values, retains unavailable periods and does not invent fatigue',()=>{
 const points=Array.from({length:7},(_,i)=>({date:`2026-12-0${i+1}`,critical:i===0?0:1,attention:null,duty_sessions:0,data_status:i===0?'unavailable':'recorded_history'}));
 points[0].date='<script>alert(1)</script>';
 const html=reportHtml({companyId:7,site:{site_name:'<img src=x>',site_code:'A-001'},days:7,overviewAt:'2026-12-07T00:00:00Z',generatedAt:'2026-12-07T00:00:00Z',data:{trend:{points,timezone:'Europe/Athens'},coverage:{current_duty_status:'unknown',guards_on_duty:99},punctuality:{},incidents:{},workload:{fatigue_risk:99},patrols:{patrols:{}}}});
 assert.ok(html.includes('&lt;img src=x&gt;'));assert.ok(!html.includes('<script>'));assert.ok(html.includes('No Data'));assert.ok(html.includes('Staffing Adequacy</th><td>No Data'));assert.ok(html.includes('Guard Performance Score</th><td>No Data'));assert.ok(html.includes('not an atomic snapshot'));assert.ok(html.includes('Content-Security-Policy'));
});
