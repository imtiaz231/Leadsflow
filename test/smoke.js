// End-to-end smoke test: boots the app on a temp DB and exercises the main requirement areas.
process.env.DB_FILE=require('path').join(require('os').tmpdir(),'lf_test_'+Date.now()+'.db');process.env.QUIET='1';process.env.DEMO_SPEED='1000000';
const crypto=require('crypto'),assert=require('assert');
const app=require('../server/index'),E=require('../server/engine');
const srv=app.listen(0);const base=`http://localhost:${srv.address().port}`;
const call=async(m,p,b,t,h={})=>{const r=await fetch(base+p,{method:m,headers:{'Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{}),...h},body:b==null?undefined:typeof b==='string'?b:JSON.stringify(b)});return{s:r.status,d:await r.json().catch(()=>({}))}};
const pump=async()=>{for(let i=0;i<8;i++){await E.tick();await new Promise(r=>setTimeout(r,30))}};
let n=0;const ok=(c,m)=>{assert(c,m);console.log('  ✓',m);n++};
(async()=>{
  const A=(await call('POST','/api/auth/register',{business:'Alpha Roofing',email:'a@a.com',password:'password1',name:'Alice'})).d,B=(await call('POST','/api/auth/register',{business:'Beta Roofing',email:'b@b.com',password:'password1'})).d;
  ok(A.token&&B.token,'registration + org creation');
  ok((await call('POST','/api/auth/login',{email:'a@a.com',password:'bad'})).s===401,'bad login rejected');
  const f=await call('POST','/api/auth/forgot',{email:'a@a.com'});const tok=new URL(f.d.dev_reset_link.replace('/#','')).searchParams.get('token');
  ok((await call('POST','/api/auth/reset',{token:tok,password:'newpass123'})).s===200&&(await call('POST','/api/auth/login',{email:'a@a.com',password:'newpass123'})).s===200,'password reset flow');
  const l1=(await call('POST','/api/leads',{name:'Pat Smith',phone:'5125551234',email:'pat@x.com',consent:true,service:'roof repair'},A.token)).d.lead;
  await pump();
  let d=(await call('GET','/api/leads/'+l1.id,null,A.token)).d;
  ok(d.messages.filter(m=>m.sender==='automation').length>=2,'instant SMS + email sent by automation');
  ok(d.lead.status==='contacted'&&d.lead.first_response_at,'first response recorded, status → contacted');
  await pump();d=(await call('GET','/api/leads/'+l1.id,null,A.token)).d;
  ok(d.messages.filter(m=>m.sender==='automation').length>=4,'delayed follow-ups executed');
  ok(d.messages.filter(m=>m.sender==='automation'&&m.channel==='sms'&&/checking in/.test(m.body)).length===1,'no duplicate messages (idempotency)');
  // stop rules: reply stops follow-up
  const l2=(await call('POST','/api/leads',{name:'Quinn',phone:'5125559999',consent:true},A.token)).d.lead;
  await E.tick();await call('POST',`/api/leads/${l2.id}/simulate-inbound`,{body:'Hi, I have a leak'},A.token);await pump();
  d=(await call('GET','/api/leads/'+l2.id,null,A.token)).d;
  ok(d.executions.some(e=>e.status==='stopped'&&e.stop_reason==='replied'),'follow-up stops when customer replies');
  ok(d.lead.service==='leak repair'&&d.lead.urgency==='high','AI extracts service + urgency');
  // AI guardrails
  let r=(await call('POST',`/api/leads/${l2.id}/simulate-inbound`,{body:'How much will it cost?'},A.token)).d;
  ok(r.escalated&&(await call('GET','/api/leads/'+l2.id,null,A.token)).d.lead.automation_paused===1,'AI escalates price question, pauses automation (no invented prices)');
  // booking via AI
  const l3=(await call('POST','/api/leads',{name:'Robin',phone:'5125558888',consent:true},A.token)).d.lead;await pump();
  r=(await call('POST',`/api/leads/${l3.id}/simulate-inbound`,{body:'Can I schedule an inspection?'},A.token)).d;ok(r.offered>0,'AI offers real slots');
  r=(await call('POST',`/api/leads/${l3.id}/simulate-inbound`,{body:'1'},A.token)).d;ok(r.booked,'customer books slot by replying with number');
  await pump();d=(await call('GET','/api/leads/'+l3.id,null,A.token)).d;
  ok(d.lead.status==='booked'&&d.appointments.length===1,'lead status booked + appointment created');
  ok(d.messages.some(m=>/confirmed/.test(m.body)),'confirmation sent');
  // double booking prevention
  const appt=d.appointments[0],svc=(await call('GET','/api/services',null,A.token)).d[0];
  const dup=await call('POST','/api/appointments',{lead_id:l1.id,service_id:svc.id,staff_id:appt.staff_id,start:appt.start_ts},A.token);ok(dup.s===409,'double-booking prevented');
  const day=appt.start_ts.slice(0,10),sl=(await call('GET',`/api/slots?service_id=${svc.id}&date=${day}`,null,A.token)).d;ok(!sl.some(s=>s.start===appt.start_ts),'booked slot removed from availability');
  const other=sl[sl.length-1];const rs=await call('POST',`/api/appointments/${appt.id}/reschedule`,{start:other.start},A.token);ok(rs.s===200,'reschedule works');
  // opt-out
  await call('POST',`/api/leads/${l1.id}/simulate-inbound`,{body:'STOP'},A.token);
  const blocked=await call('POST',`/api/leads/${l1.id}/messages`,{channel:'sms',body:'hello'},A.token);ok(blocked.s===422,'messages blocked after STOP opt-out');
  // consent
  const l4=(await call('POST','/api/leads',{name:'NoConsent',phone:'5125557777'},A.token)).d.lead;await pump();
  ok((await call('GET','/api/leads/'+l4.id,null,A.token)).d.messages.length===0,'no SMS without consent');
  // tenant isolation
  ok((await call('GET','/api/leads/'+l1.id,null,B.token)).s===404,'tenant isolation: other org cannot read lead');
  ok((await call('PATCH','/api/leads/'+l1.id,{status:'won'},B.token)).s===404,'tenant isolation: other org cannot modify lead');
  ok((await call('GET','/api/leads',null,B.token)).d.length===0,'tenant isolation: lead list scoped');
  // RBAC
  const ag=await call('POST','/api/team',{email:'ag@a.com',password:'password1',role:'agent',name:'Agent'},A.token);const AG=(await call('POST','/api/auth/login',{email:'ag@a.com',password:'password1'})).d.token;
  ok(ag.s===200&&(await call('PUT','/api/org',{name:'x'},AG)).s===403,'RBAC: agent cannot change settings');
  ok((await call('GET','/api/admin/overview',null,A.token)).s===403,'super-admin area blocked for tenants');
  // public form + webhook
  const org=(await call('GET','/api/org',null,A.token)).d;
  ok((await call('POST','/api/public/leads/'+org.slug,{name:'Web Lead',email:'w@x.com',consent:true})).s===200,'public embeddable form captures lead');
  const body=JSON.stringify({name:'API Lead',email:'api@x.com',source:'google_ads'});
  ok((await call('POST','/api/webhooks/leads',body,null,{'x-api-key':org.api_key,'x-signature':'bad'})).s===401,'webhook rejects bad signature');
  ok((await call('POST','/api/webhooks/leads',body,null,{'x-api-key':org.api_key,'x-signature':crypto.createHmac('sha256',org.webhook_secret).update(body).digest('hex')})).s===200,'webhook accepts signed lead');
  // analytics + super admin
  const an=(await call('GET','/api/analytics',null,A.token)).d;ok(an.total>=5&&an.avg_response_min!==null&&an.appointments>=1,'analytics report');
  const SA=(await call('POST','/api/auth/login',{email:'admin@leadflow.local',password:'admin12345'})).d.token;
  const ov=(await call('GET','/api/admin/overview',null,SA)).d;ok(ov.orgs===2,'super-admin overview');
  await call('POST','/api/admin/orgs/2',{status:'suspended'},SA);ok((await call('GET','/api/leads',null,B.token)).s===401,'suspended org locked out');
  console.log(`\nAll ${n} checks passed.`);srv.close();process.exit(0);
})().catch(e=>{console.error('\nFAILED:',e.message);console.error(e.stack.split('\n').slice(1,3).join('\n'));process.exit(1)});
