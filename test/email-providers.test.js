const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createEmailProvider}=require('../notifications/email-providers');
const {createPostmarkProvider}=require('../notifications/email-providers/postmark');
const request={to:'one@example.invalid',subject:'Synthetic subject',text:'Synthetic content',metadata:{aegis_delivery_id:'42'},timeoutMs:10000};
const expected=(status,safeErrorCode=null,messageId=null)=>({status,provider:'postmark',messageId,safeErrorCode});

test('provider boundary keeps vendor headers, request construction and parsing outside shared worker/factory',()=>{
 const root=path.join(__dirname,'..');
 const shared=fs.readFileSync(path.join(root,'notifications/email-notifications.js'),'utf8');
 const factory=fs.readFileSync(path.join(root,'notifications/email-providers/index.js'),'utf8');
 const adapter=fs.readFileSync(path.join(root,'notifications/email-providers/postmark.js'),'utf8');
 assert.doesNotMatch(shared,/postmark|POSTMARK|X-Postmark|\bErrorCode\b|\bMessageID\b|\bMessageStream\b|\bTextBody\b/);
 assert.doesNotMatch(factory,/api\.postmarkapp|X-Postmark|POSTMARK_SERVER_TOKEN|\bErrorCode\b|\bMessageID\b|\bMessageStream\b/);
 assert.match(adapter,/https:\/\/api\.postmarkapp\.com\/email/);assert.match(adapter,/X-Postmark-Server-Token/);
 assert.match(adapter,/result\?\.ErrorCode/);assert.match(adapter,/result\.MessageID/);
 assert.match(shared,/emailProvider\.send\(/);assert.match(shared,/result\.safeErrorCode/);
});
test('missing selection and explicit postmark use equivalent normalized contract and one To',async()=>{
 for(const selected of [undefined,'postmark']){
  const calls=[];
  const provider=createEmailProvider({env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC',...(selected===undefined?{}:{EMAIL_PROVIDER:selected})},fetchImpl:async(url,options)=>{
   calls.push({url,options,body:JSON.parse(options.body)});
   return {ok:true,status:200,json:async()=>({ErrorCode:0,MessageID:'synthetic-message'})};
  }});
  assert.deepEqual(await provider.send(request),expected('sent',null,'synthetic-message'));
  assert.equal(calls.length,1);const call=calls[0];assert.equal(call.url,'https://api.postmarkapp.com/email');
  assert.equal(call.options.headers['X-Postmark-Server-Token'],'SYNTHETIC');
  assert.deepEqual(call.body,{From:'info@eliaskalyvas.gr',To:request.to,Subject:request.subject,TextBody:request.text,MessageStream:'outbound',Metadata:request.metadata});
  assert.equal(typeof call.body.To,'string');assert.ok(!/[,;]/.test(call.body.To));assert.ok(!('Cc' in call.body)&&!('Bcc' in call.body));
  assert.ok(call.options.signal instanceof AbortSignal);
 }
});
test('unknown/empty provider fails closed without fallback, network request, or configuration-value disclosure',async()=>{
 for(const value of ['ses','../../postmark','SECRET_CONFIGURATION_VALUE','',null]){
  let calls=0;
  const provider=createEmailProvider({env:{EMAIL_PROVIDER:value,POSTMARK_SERVER_TOKEN:'SYNTHETIC'},fetchImpl:async()=>{calls++;assert.fail('No fallback network request');}});
  const result=await provider.send(request);
  assert.deepEqual(result,{status:'failed',provider:'unconfigured',messageId:null,safeErrorCode:'EMAIL_PROVIDER_UNSUPPORTED'});
  assert.equal(calls,0);assert.ok(!JSON.stringify(result).includes('SECRET_CONFIGURATION_VALUE'));
 }
});
test('Postmark adapter rejects recipient lists and header injection before network',async()=>{
 let calls=0;const p=createPostmarkProvider({env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC'},fetchImpl:async()=>calls++});
 for(const to of ['one@example.invalid,two@example.invalid','one@example.invalid;two@example.invalid','Name <one@example.invalid>','one@example.invalid\r\nBcc: other@example.invalid','one@two@example.invalid']){
  assert.deepEqual(await p.send({...request,to}),expected('failed','EMAIL_DESTINATION_INVALID'));
 }
 assert.equal(calls,0);
});
test('Postmark accepted success/rejection/ambiguous-outcome classification remains equivalent',async t=>{
 const cases=[
  {name:'success',ok:true,status:200,json:{ErrorCode:0,MessageID:'synthetic'},result:expected('sent',null,'synthetic')},
  {name:'message ID truncation unchanged',ok:true,status:200,json:{ErrorCode:0,MessageID:'x'.repeat(150)},result:expected('sent',null,'x'.repeat(100))},
  {name:'explicit rate rejection',ok:false,status:429,json:{ErrorCode:429},result:expected('retry','EMAIL_RATE_LIMITED')},
  {name:'quota rejection is terminal',ok:false,status:422,json:{ErrorCode:405,Message:'SENSITIVE_PROVIDER_RESPONSE'},result:expected('failed','EMAIL_PROVIDER_REJECTED')},
  {name:'authentication rejection is terminal',ok:false,status:401,json:{ErrorCode:10},result:expected('failed','EMAIL_PROVIDER_REJECTED')},
  {name:'missing message ID remains uncertain',ok:true,status:200,json:{ErrorCode:0},result:expected('unknown','EMAIL_PROVIDER_OUTCOME_UNKNOWN')},
  {name:'malformed body remains uncertain',ok:true,status:200,json:null,result:expected('unknown','EMAIL_PROVIDER_OUTCOME_UNKNOWN')},
  {name:'unclassified server failure is not automatically replayed',ok:false,status:503,json:{},result:expected('unknown','EMAIL_PROVIDER_OUTCOME_UNKNOWN')},
  {name:'invalid JSON remains uncertain',ok:true,status:200,badJson:true,result:expected('unknown','EMAIL_PROVIDER_OUTCOME_UNKNOWN')},
  {name:'network/timeout uncertainty remains non-retryable',throw:true,result:expected('unknown','EMAIL_TRANSPORT_OUTCOME_UNKNOWN')},
 ];
 for(const c of cases)await t.test(c.name,async()=>{
  const p=createPostmarkProvider({env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC'},fetchImpl:async()=>{
   if(c.throw)throw Error('SENSITIVE_TOKEN_AND_RESPONSE');
   return {ok:c.ok,status:c.status,json:async()=>{if(c.badJson)throw Error('SENSITIVE_PARSE');return c.json;}};
  }});
  const result=await p.send(request);assert.deepEqual(result,c.result);assert.ok(!JSON.stringify(result).includes('SENSITIVE'));
 });
 await t.test('missing token does not request provider',async()=>{
  const p=createPostmarkProvider({env:{},fetchImpl:()=>assert.fail('No live request')});assert.deepEqual(await p.send(request),expected('failed','EMAIL_NOT_CONFIGURED'));
 });
});
test('Postmark adapter honors the generic timeout without changing the existing ten-second ceiling',async()=>{
 const p=createPostmarkProvider({env:{POSTMARK_SERVER_TOKEN:'SYNTHETIC'},fetchImpl:async(_url,{signal})=>new Promise((resolve,reject)=>{
  signal.addEventListener('abort',()=>reject(Error('SENSITIVE_TIMEOUT')),{once:true});
 })});
 // Keep the harness alive while AbortSignal.timeout (unref internally) is exercised.
 const hold=setTimeout(()=>{},1000);
 try{assert.deepEqual(await p.send({...request,timeoutMs:20}),expected('unknown','EMAIL_TRANSPORT_OUTCOME_UNKNOWN'));}finally{clearTimeout(hold);}
});
