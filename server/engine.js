// Core domain engine: leads, messaging, workflows/jobs, booking, inbound handling.
const db=require('./db'),L=require('./lib'),providers=require('./providers'),AI=require('./ai');
const {now,activity,notify,normPhone,normEmail}=L;
const SPEED=()=>Number(process.env.DEMO_SPEED)||1;
const STOP_STATUSES=['booked','inactive','won','lost'];
const PLANS={founding:{name:'Founding Pilot',price:250,setup:200,leads:1000,users:5},starter:{name:'Starter',price:99,setup:0,leads:150,users:2},growth:{name:'Growth',price:399,setup:0,leads:2000,users:15}};
// A subscription lets the business operate when it is active, in a still-valid trial, or past_due (grace period). Canceled/expired trials are blocked.
function subscriptionOk(orgId){const s=db.prepare('SELECT status,renews_at FROM subscriptions WHERE org_id=?').get(orgId);if(!s)return true;
  if(s.status==='canceled')return false;if(s.status==='trialing'&&s.renews_at&&Date.parse(s.renews_at)<Date.now())return false;return true}
const getOrg=id=>db.prepare('SELECT * FROM organizations WHERE id=?').get(id);
const getLead=(orgId,id)=>db.prepare('SELECT * FROM leads WHERE id=? AND org_id=?').get(id,orgId);
const httpErr=(status,msg)=>Object.assign(new Error(msg),{status});
const render=(t,l,o)=>String(t||'').replace(/{{\s*(\w+)\s*}}/g,(m,k)=>({name:l.name||'',first_name:(l.name||'there').split(' ')[0],business:o.name,service:l.service||'roofing',phone:o.phone||''}[k]??''));
const nowLocal=tz=>new Date().toLocaleString('sv-SE',{timeZone:tz||'America/Chicago'}).replace(' ','T').slice(0,16);
const addMin=(s,m)=>new Date(Date.parse(s+':00Z')+m*60000).toISOString().slice(0,16);
const fmtAppt=s=>new Date(s+':00Z').toLocaleString('en-US',{timeZone:'UTC',weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
const toMin=t=>{const [h,m]=t.split(':').map(Number);return h*60+m};
const pad=n=>String(n).padStart(2,'0');

/* ---------- jobs (DB-backed queue: delays, retries, idempotency) ---------- */
function enqueue(orgId,type,payload,runAt,idem){
  return db.prepare('INSERT OR IGNORE INTO jobs(org_id,type,payload,run_at,idem_key,created_at) VALUES(?,?,?,?,?,?)').run(orgId,type,JSON.stringify(payload),runAt,idem||null,now());
}
const handlers={};
let running=false;
async function tick(){
  if(running)return;running=true;
  try{
    const rows=db.prepare("SELECT * FROM jobs WHERE status='pending' AND run_at<=? ORDER BY run_at LIMIT 25").all(Date.now());
    for(const j of rows){
      if(!db.prepare("UPDATE jobs SET status='processing' WHERE id=? AND status='pending'").run(j.id).changes)continue;
      try{await handlers[j.type](JSON.parse(j.payload),j);db.prepare("UPDATE jobs SET status='done' WHERE id=?").run(j.id)}
      catch(e){const a=j.attempts+1;
        if(a>=5){db.prepare("UPDATE jobs SET status='failed',attempts=?,last_error=? WHERE id=?").run(a,e.message,j.id);if(j.org_id)notify(j.org_id,`Automation job failed after ${a} attempts: ${e.message}`)}
        else db.prepare("UPDATE jobs SET status='pending',attempts=?,last_error=?,run_at=? WHERE id=?").run(a,e.message,Date.now()+Math.min(60000,1000*2**a)/Math.min(SPEED(),30),j.id)}
    }
  }finally{running=false}
}
function startRunner(){db.prepare("UPDATE jobs SET status='pending' WHERE status='processing'").run();return setInterval(()=>tick().catch(console.error),1000)}

/* ---------- messaging with consent / opt-out / idempotency ---------- */
const suppressed=(orgId,l)=>{const a=[normPhone(l.phone),normEmail(l.email)].filter(Boolean);return a.some(x=>db.prepare('SELECT 1 FROM suppression WHERE org_id=? AND address=?').get(orgId,x))};
async function sendMessage({orgId,leadId,channel,body,subject,sender='human',idem=null}){
  const o=getOrg(orgId),l=getLead(orgId,leadId);if(!l)return{ok:false,reason:'lead not found'};
  if(idem&&db.prepare('SELECT 1 FROM messages WHERE org_id=? AND idem_key=?').get(orgId,idem))return{ok:false,skipped:true,reason:'duplicate prevented'};
  let reason=null;
  if(!subscriptionOk(orgId))reason='subscription inactive';
  else if(l.opted_out||suppressed(orgId,l))reason='lead opted out';
  else if(channel==='sms'&&!l.phone)reason='no phone number';
  else if(channel==='sms'&&!l.sms_consent)reason='no SMS consent on record';
  else if(channel==='email'&&!l.email)reason='no email address';
  if(reason){activity(orgId,leadId,'message_blocked',{channel,reason});return{ok:false,reason}}
  let text=body;if(channel==='email')text+=`\n\n--\n${o.name}${o.address?', '+o.address:''}\nReply STOP to unsubscribe.${process.env.APP_URL?`\nOr unsubscribe here: ${process.env.APP_URL.replace(/\/+$/,'')}/unsubscribe/${orgId}/${leadId}/${L.unsubSig(orgId,leadId)}`:''}`;
  const ts=now();
  const r=db.prepare("INSERT INTO messages(org_id,lead_id,channel,direction,sender,body,subject,status,idem_key,created_at) VALUES(?,?,?,?,?,?,?,'queued',?,?)").run(orgId,leadId,channel,'out',sender,body,subject||null,idem,ts);
  try{
    const res=await providers.send(o,channel,{to:channel==='sms'?normPhone(l.phone):l.email,subject,body:text});
    db.prepare('UPDATE messages SET status=?,provider_id=? WHERE id=?').run(res.status,res.id,r.lastInsertRowid);
    if(!l.first_response_at)db.prepare("UPDATE leads SET first_response_at=?,status=CASE WHEN status='new' THEN 'contacted' ELSE status END,updated_at=? WHERE id=?").run(ts,ts,leadId);
    activity(orgId,leadId,'message_sent',{channel,sender,message_id:r.lastInsertRowid});
    return{ok:true,id:r.lastInsertRowid};
  }catch(e){
    db.prepare("UPDATE messages SET status='failed',error=?,idem_key=NULL WHERE id=?").run(e.message,r.lastInsertRowid);
    activity(orgId,leadId,'message_failed',{channel,error:e.message});
    return{ok:false,reason:e.message,transient:true};
  }
}
function optOut(orgId,l,source='customer'){
  db.prepare('UPDATE leads SET opted_out=1,updated_at=? WHERE id=?').run(now(),l.id);
  for(const a of [normPhone(l.phone),normEmail(l.email)].filter(Boolean))db.prepare('INSERT OR IGNORE INTO suppression(org_id,address,reason,created_at) VALUES(?,?,?,?)').run(orgId,a,source,now());
  db.prepare("INSERT INTO consents(org_id,lead_id,channel,granted,source,created_at) VALUES(?,?,'all',0,?,?)").run(orgId,l.id,source,now());
  stopExecutions(orgId,l.id,'opted_out',true);activity(orgId,l.id,'opted_out',{source});notify(orgId,`${l.name||'A lead'} opted out of messages`,l.id);
}
function optIn(orgId,l){
  db.prepare('UPDATE leads SET opted_out=0,sms_consent=1,updated_at=? WHERE id=?').run(now(),l.id);
  for(const a of [normPhone(l.phone),normEmail(l.email)].filter(Boolean))db.prepare('DELETE FROM suppression WHERE org_id=? AND address=?').run(orgId,a);
  db.prepare("INSERT INTO consents(org_id,lead_id,channel,granted,source,created_at) VALUES(?,?,'sms',1,'customer_start_keyword',?)").run(orgId,l.id,now());activity(orgId,l.id,'opted_in',{});
}

/* ---------- leads ---------- */
function monthLeadCount(orgId){return db.prepare("SELECT COUNT(*) c FROM leads WHERE org_id=? AND created_at>=?").get(orgId,new Date(new Date().getFullYear(),new Date().getMonth(),1).toISOString()).c}
function createLead(orgId,d,{source='manual',userId=null,consent=false}={}){
  const sub=db.prepare('SELECT * FROM subscriptions WHERE org_id=?').get(orgId),plan=PLANS[sub&&sub.plan]||PLANS.founding;
  if(!subscriptionOk(orgId))throw httpErr(402,'Subscription inactive or trial ended. Please subscribe under Settings → Billing.');
  if(d.assigned_to&&!db.prepare('SELECT 1 FROM users WHERE id=? AND org_id=? AND active=1').get(d.assigned_to,orgId))d={...d,assigned_to:null};
  const phone=normPhone(d.phone),email=normEmail(d.email);
  if(!phone&&!email)throw httpErr(400,'Phone or email is required');
  const dup=db.prepare('SELECT * FROM leads WHERE org_id=? AND ((phone IS NOT NULL AND phone=?) OR (email IS NOT NULL AND email=?))').get(orgId,phone,email);
  if(dup){activity(orgId,dup.id,'duplicate_enquiry',{source,message:d.message||null});notify(orgId,`${dup.name||'Existing lead'} enquired again (${source})`,dup.id);return{lead:dup,duplicate:true}}
  if(monthLeadCount(orgId)>=plan.leads)throw httpErr(402,`Monthly lead limit (${plan.leads}) reached for the ${plan.name} plan`);
  const ts=now(),o=getOrg(orgId);
  const r=db.prepare('INSERT INTO leads(org_id,name,phone,email,source,service,location,status,assigned_to,sms_consent,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(orgId,String(d.name||'').slice(0,120)||null,phone,email,source,d.service||null,d.location||null,'new',d.assigned_to||roundRobin(orgId),consent?1:0,ts,ts);
  const id=r.lastInsertRowid;
  if(consent)db.prepare("INSERT INTO consents(org_id,lead_id,channel,granted,source,created_at) VALUES(?,?,'sms',1,?,?)").run(orgId,id,source,ts);
  activity(orgId,id,'lead_created',{source,by:userId,message:d.message||null});
  if(d.message){db.prepare("INSERT INTO messages(org_id,lead_id,channel,direction,sender,body,status,created_at) VALUES(?,?,?,'in','customer',?,'received',?)").run(orgId,id,phone?'sms':'email',String(d.message).slice(0,1000),ts)}
  notify(orgId,`New lead: ${d.name||phone||email} (${source})`,id);
  trigger(orgId,'lead_created',id);
  return{lead:getLead(orgId,id),duplicate:false};
}
function roundRobin(orgId){const u=db.prepare("SELECT u.id,(SELECT COUNT(*) FROM leads l WHERE l.assigned_to=u.id AND l.status IN ('new','contacted','qualified')) n FROM users u WHERE u.org_id=? AND u.active=1 ORDER BY n,u.id LIMIT 1").get(orgId);return u?u.id:null}

/* ---------- workflows ---------- */
function trigger(orgId,event,leadId){
  for(const wf of db.prepare('SELECT * FROM workflows WHERE org_id=? AND trigger=? AND active=1').all(orgId,event)){
    if(db.prepare("SELECT 1 FROM workflow_executions WHERE org_id=? AND workflow_id=? AND lead_id=? AND status='running'").get(orgId,wf.id,leadId))continue;
    const ts=now(),r=db.prepare("INSERT INTO workflow_executions(org_id,workflow_id,lead_id,status,created_at,updated_at) VALUES(?,?,?,'running',?,?)").run(orgId,wf.id,leadId,ts,ts);
    enqueue(orgId,'wf_step',{exec_id:r.lastInsertRowid},Date.now(),`wf:${r.lastInsertRowid}:0`);
  }
}
function stopExecutions(orgId,leadId,reason,force=false){
  for(const ex of db.prepare("SELECT e.*,w.stop_on FROM workflow_executions e JOIN workflows w ON w.id=e.workflow_id WHERE e.org_id=? AND e.lead_id=? AND e.status='running'").all(orgId,leadId)){
    const so=JSON.parse(ex.stop_on||'[]');
    if(force||so.includes(reason))finishExec(ex.id,'stopped',reason,`Stopped: ${reason}`);
  }
}
function finishExec(id,status,reason,note){const ex=db.prepare('SELECT log FROM workflow_executions WHERE id=?').get(id),log=JSON.parse(ex.log);if(note)log.push({at:now(),note});db.prepare('UPDATE workflow_executions SET status=?,stop_reason=?,log=?,updated_at=? WHERE id=?').run(status,reason||null,JSON.stringify(log),now(),id)}
function stopReason(ex,wf,l){
  const so=JSON.parse(wf.stop_on||'[]');
  if(l.opted_out)return'opted_out';
  if(so.includes('paused')&&l.automation_paused)return'paused';
  if(so.includes('replied')&&db.prepare("SELECT 1 FROM messages WHERE org_id=? AND lead_id=? AND direction='in' AND created_at>?").get(ex.org_id,l.id,ex.created_at))return'replied';
  if(so.includes('booked')&&(STOP_STATUSES.includes(l.status)||db.prepare("SELECT 1 FROM appointments WHERE org_id=? AND lead_id=? AND status='scheduled'").get(ex.org_id,l.id)))return'booked';
  return null;
}
handlers.wf_step=async({exec_id})=>{
  const ex=db.prepare('SELECT * FROM workflow_executions WHERE id=?').get(exec_id);if(!ex||ex.status!=='running')return;
  const wf=db.prepare('SELECT * FROM workflows WHERE id=?').get(ex.workflow_id),steps=JSON.parse(wf.steps),log=JSON.parse(ex.log),o=getOrg(ex.org_id);
  let idx=ex.current_step;
  const save=(status='running')=>db.prepare('UPDATE workflow_executions SET current_step=?,log=?,status=?,updated_at=? WHERE id=?').run(idx,JSON.stringify(log),status,now(),exec_id);
  while(idx<steps.length){
    const l=getLead(ex.org_id,ex.lead_id);
    const why=l?stopReason(ex,wf,l):'lead_deleted';
    if(why){log.push({at:now(),step:idx,note:`Skipped remaining steps: ${why}`});save('stopped');db.prepare('UPDATE workflow_executions SET stop_reason=? WHERE id=?').run(why,exec_id);return}
    const s=steps[idx];
    if(s.type==='delay'){const ms=Math.round((Number(s.seconds)||0)*1000/SPEED());log.push({at:now(),step:idx,note:`Waiting ${s.seconds}s`});idx++;save();enqueue(ex.org_id,'wf_step',{exec_id},Date.now()+ms,`wf:${exec_id}:${idx}`);return}
    if(s.type==='message'){
      const tpl=s.template_id?db.prepare('SELECT * FROM templates WHERE id=? AND org_id=?').get(s.template_id,ex.org_id):null;
      const res=await sendMessage({orgId:ex.org_id,leadId:l.id,channel:s.channel||tpl&&tpl.channel||'sms',body:render(s.body||tpl&&tpl.body,l,o),subject:render(s.subject||tpl&&tpl.subject||'',l,o),sender:'automation',idem:`wf:${exec_id}:${idx}`});
      if(res.transient){log.push({at:now(),step:idx,note:`Provider error, will retry: ${res.reason}`});save();throw new Error(res.reason)}
      log.push({at:now(),step:idx,note:res.ok?`Sent ${s.channel||'sms'}`:`Skipped message: ${res.reason}`});
    }else if(s.type==='condition'){
      const v={has_phone:!!l.phone&&!!l.sms_consent,has_email:!!l.email,urgent:l.urgency==='high',status_is:l.status===s.value}[s.check];
      log.push({at:now(),step:idx,note:`Condition ${s.check}: ${v}`});
      if(!v){if(s.onFail==='stop'){idx=steps.length;log.push({at:now(),note:'Stopped by condition'});save('completed');return}idx++}
    }else if(s.type==='assign'){db.prepare('UPDATE leads SET assigned_to=? WHERE id=?').run(s.user_id||roundRobin(ex.org_id),l.id);log.push({at:now(),step:idx,note:'Assigned lead'})}
    else if(s.type==='status'){db.prepare('UPDATE leads SET status=?,updated_at=? WHERE id=?').run(s.value,now(),l.id);activity(ex.org_id,l.id,'status_changed',{to:s.value,by:'automation'});log.push({at:now(),step:idx,note:`Status → ${s.value}`})}
    else if(s.type==='notify'){notify(ex.org_id,render(s.text,l,o),l.id);log.push({at:now(),step:idx,note:'Notified team'})}
    idx++;
  }
  log.push({at:now(),note:'Workflow completed'});save('completed');
};

/* ---------- booking ---------- */
function slots(orgId,serviceId,date,limit=200){
  const sv=db.prepare('SELECT * FROM services WHERE id=? AND org_id=? AND active=1').get(serviceId,orgId);if(!sv)throw httpErr(404,'Service not found');
  const o=getOrg(orgId),wd=new Date(date+'T00:00:00Z').getUTCDay(),cur=nowLocal(o.timezone),out=new Map();
  const avs=db.prepare('SELECT a.*,u.name staff_name FROM availability a JOIN users u ON u.id=a.user_id WHERE a.org_id=? AND a.weekday=? AND u.active=1 ORDER BY u.id').all(orgId,wd);
  for(const av of avs)for(let t=toMin(av.start);t+sv.duration_min<=toMin(av.end);t+=30){
    const start=`${date}T${pad(Math.floor(t/60))}:${pad(t%60)}`,end=addMin(start,sv.duration_min);
    if(start<=cur||out.has(start))continue;
    if(db.prepare("SELECT 1 FROM appointments WHERE org_id=? AND staff_id=? AND status='scheduled' AND start_ts<? AND end_ts>?").get(orgId,av.user_id,end,start))continue;
    out.set(start,{start,end,staff_id:av.user_id,staff_name:av.staff_name});if(out.size>=limit)break;
  }
  return[...out.values()];
}
function book(orgId,{lead_id,service_id,staff_id,start},by='staff'){
  const l=getLead(orgId,lead_id),sv=db.prepare('SELECT * FROM services WHERE id=? AND org_id=?').get(service_id,orgId);
  if(!l||!sv)throw httpErr(404,'Lead or service not found');
  const o=getOrg(orgId);if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(start||''))throw httpErr(400,'Invalid start time');
  const end=addMin(start,sv.duration_min);let id;
  db.transaction(()=>{
    let staff=staff_id;
    const free=s=>!db.prepare("SELECT 1 FROM appointments WHERE org_id=? AND staff_id=? AND status='scheduled' AND start_ts<? AND end_ts>?").get(orgId,s,end,start);
    const wd=new Date(start.slice(0,10)+'T00:00:00Z').getUTCDay(),t=toMin(start.slice(11)),t2=t+sv.duration_min;
    const works=s=>db.prepare('SELECT 1 FROM availability WHERE org_id=? AND user_id=? AND weekday=? AND start<=? AND end>=?').get(orgId,s,wd,start.slice(11),end.slice(11));
    if(!staff){staff=db.prepare('SELECT user_id FROM availability WHERE org_id=? AND weekday=?').all(orgId,wd).map(x=>x.user_id).find(s=>works(s)&&free(s))}
    if(!staff||!works(staff))throw httpErr(409,'No staff available at that time');
    if(!free(staff))throw httpErr(409,'That time slot was just taken');
    if(start<=nowLocal(o.timezone))throw httpErr(400,'Time is in the past');
    id=db.prepare('INSERT INTO appointments(org_id,lead_id,service_id,staff_id,start_ts,end_ts,created_at) VALUES(?,?,?,?,?,?,?)').run(orgId,lead_id,service_id,staff,start,end,now()).lastInsertRowid;
  })();
  const ts=now();db.prepare("UPDATE leads SET status='booked',ai_state=NULL,updated_at=? WHERE id=?").run(ts,lead_id);
  activity(orgId,lead_id,'appointment_booked',{appointment_id:id,start,by});notify(orgId,`Appointment booked: ${l.name||'lead'} on ${fmtAppt(start)}`,lead_id);
  stopExecutions(orgId,lead_id,'booked');trigger(orgId,'appointment_booked',lead_id);scheduleReminders(orgId,id);
  return db.prepare('SELECT * FROM appointments WHERE id=?').get(id);
}
function scheduleReminders(orgId,apptId){
  const a=db.prepare('SELECT * FROM appointments WHERE id=?').get(apptId),o=getOrg(orgId);
  const delta=Date.parse(nowLocal(o.timezone)+':00Z')-Date.now(),startMs=Date.parse(a.start_ts+':00Z')-delta;
  for(const [kind,min] of [['24h',1440],['2h',120]]){const at=startMs-min*60000;if(at>Date.now())enqueue(orgId,'reminder',{appt_id:apptId,kind,start:a.start_ts},Math.round(Date.now()+(at-Date.now())/SPEED()),`rem:${apptId}:${a.start_ts}:${kind}`)}
}
handlers.reminder=async({appt_id,kind,start})=>{
  const a=db.prepare('SELECT * FROM appointments WHERE id=?').get(appt_id);if(!a||a.status!=='scheduled'||a.start_ts!==start)return;
  const l=getLead(a.org_id,a.lead_id),o=getOrg(a.org_id);
  const body=`Reminder from ${o.name}: your appointment is ${fmtAppt(a.start_ts)}. Reply STOP to opt out.`;
  const ch=l.phone&&l.sms_consent?'sms':'email';
  const r=await sendMessage({orgId:a.org_id,leadId:l.id,channel:ch,body,subject:'Appointment reminder',sender:'automation',idem:`rem:${a.id}:${a.start_ts}:${kind}`});
  if(r.transient)throw new Error(r.reason);
};
function cancelAppt(orgId,id){
  const a=db.prepare("SELECT * FROM appointments WHERE id=? AND org_id=? AND status='scheduled'").get(id,orgId);if(!a)throw httpErr(404,'Appointment not found');
  db.prepare("UPDATE appointments SET status='cancelled' WHERE id=?").run(id);
  db.prepare("UPDATE leads SET status='qualified',updated_at=? WHERE id=? AND status='booked'").run(now(),a.lead_id);
  activity(orgId,a.lead_id,'appointment_cancelled',{appointment_id:id});return a;
}
function reschedule(orgId,id,start){
  const a=db.prepare("SELECT * FROM appointments WHERE id=? AND org_id=? AND status='scheduled'").get(id,orgId);if(!a)throw httpErr(404,'Appointment not found');
  db.prepare("UPDATE appointments SET status='rescheduled' WHERE id=?").run(id);
  try{const n=book(orgId,{lead_id:a.lead_id,service_id:a.service_id,staff_id:a.staff_id,start},'reschedule');activity(orgId,a.lead_id,'appointment_rescheduled',{from:a.start_ts,to:start});return n}
  catch(e){db.prepare("UPDATE appointments SET status='scheduled' WHERE id=?").run(id);throw e}
}

/* ---------- inbound messages + AI assistant ---------- */
async function handleInbound(orgId,leadId,channel,text){
  const o=getOrg(orgId);let l=getLead(orgId,leadId);if(!l)throw httpErr(404,'Lead not found');
  text=String(text||'').slice(0,1000);const ts=now();
  db.prepare("INSERT INTO messages(org_id,lead_id,channel,direction,sender,body,status,created_at) VALUES(?,?,?,'in','customer',?,'received',?)").run(orgId,leadId,channel,text,ts);
  if(channel==='sms'&&!l.opted_out&&!l.sms_consent)db.prepare('UPDATE leads SET sms_consent=1 WHERE id=?').run(leadId);
  activity(orgId,leadId,'message_received',{channel});
  const a=AI.analyze(text);
  if(a.intent==='stop'){optOut(orgId,l,'stop_keyword');return{intent:'stop'}}
  if(a.intent==='start'){optIn(orgId,l);await sendMessage({orgId,leadId,channel:'sms',body:`You're subscribed again to messages from ${o.name}. Reply STOP to opt out.`,sender:'automation'});return{intent:'start'}}
  if(l.opted_out)return{intent:a.intent,ignored:true};
  const up={};if(!l.service&&a.service)up.service=a.service;if(!l.location&&a.zip)up.location=a.zip;if(a.urgency==='high'&&l.urgency!=='high')up.urgency='high';
  if(Object.keys(up).length){db.prepare(`UPDATE leads SET ${Object.keys(up).map(k=>k+'=?').join(',')},updated_at=? WHERE id=?`).run(...Object.values(up),ts,leadId);activity(orgId,leadId,'details_extracted',up)}
  stopExecutions(orgId,leadId,'replied');
  notify(orgId,`Reply from ${l.name||l.phone||l.email}: ${text.slice(0,60)}`,leadId);trigger(orgId,'inbound_message',leadId);
  l=getLead(orgId,leadId);
  if(!o.ai_enabled||l.automation_paused)return{intent:a.intent,ai:false};
  const say=body=>sendMessage({orgId,leadId,channel,body,subject:'Re: your enquiry',sender:'ai'});
  const escalate=async why=>{db.prepare('UPDATE leads SET automation_paused=1,updated_at=? WHERE id=?').run(now(),leadId);activity(orgId,leadId,'ai_escalated',{reason:why});notify(orgId,`Needs a human: ${l.name||'lead'} (${why})`,leadId);await say(`Thanks — I've passed this to our team and someone will get back to you shortly.`);return{intent:a.intent,escalated:why}};
  const offer=async()=>{
    const sv=db.prepare('SELECT * FROM services WHERE org_id=? AND active=1 ORDER BY id LIMIT 1').get(orgId);if(!sv)return escalate('no services configured');
    const picks=[];for(let d=0;d<7&&picks.length<3;d++){const day=new Date(Date.now()+d*864e5).toISOString().slice(0,10);for(const s of slots(orgId,sv.id,day)){if(picks.length<3&&(!picks.length||d>0||picks.length<2))picks.push({...s,service_id:sv.id});if(picks.length>=3)break}}
    if(!picks.length)return escalate('no availability');
    db.prepare('UPDATE leads SET ai_state=? WHERE id=?').run(JSON.stringify({offered:picks}),leadId);
    await say(`We can come out for a ${sv.name.toLowerCase()}. Available times:\n${picks.map((p,i)=>`${i+1}) ${fmtAppt(p.start)}`).join('\n')}\nReply with the number to book.`);return{intent:a.intent,offered:picks.length};
  };
  if(a.intent==='slot'){const st=l.ai_state?JSON.parse(l.ai_state):null,p=st&&st.offered[a.slot-1];
    if(!p)return offer();
    try{book(orgId,{lead_id:leadId,service_id:p.service_id,staff_id:p.staff_id,start:p.start},'ai');return{intent:'slot',booked:true}}catch(e){if(e.status===409)return offer();throw e}}
  if(a.intent==='human')return escalate('customer asked for a person');
  if(a.intent==='price')return escalate('pricing question');
  if(a.intent==='warranty')return escalate('warranty/licensing question');
  if(a.intent==='booking')return offer();
  if(a.intent==='hours'&&o.business_hours){await say(`Our hours: ${o.business_hours}.`);return{intent:'hours'}}
  if(a.intent==='area'&&o.service_areas){await say(`We serve: ${o.service_areas}.`);return{intent:'area'}}
  const faq=AI.faqAnswer(o,text);if(faq){await say(faq);return{intent:a.intent,faq:true}}
  l=getLead(orgId,leadId);
  if(!l.service){await say('Thanks for reaching out! What roofing help do you need (leak, repair, replacement or inspection)?');return{intent:a.intent,asked:'service'}}
  if(!l.location){await say('Got it. What is your ZIP code so we can confirm we serve your area?');return{intent:a.intent,asked:'location'}}
  if(['new','contacted'].includes(l.status)){db.prepare("UPDATE leads SET status='qualified',updated_at=? WHERE id=?").run(now(),leadId);activity(orgId,leadId,'status_changed',{to:'qualified',by:'ai'})}
  return offer();
}

/* ---------- org defaults ---------- */
function seedOrg(orgId,ownerId){
  const T=(name,channel,subject,body)=>db.prepare('INSERT INTO templates(org_id,name,channel,subject,body) VALUES(?,?,?,?,?)').run(orgId,name,channel,subject,body).lastInsertRowid;
  T('Instant response','sms','',"Hi {{first_name}}, thanks for contacting {{business}}! We got your request about {{service}}. Can we schedule a free inspection? Reply with a good time or reply STOP to opt out.");
  T('Follow-up 1','sms','',"Hi {{first_name}}, just checking in from {{business}}. Still need help with your roof? Reply here and we'll get you booked. Reply STOP to opt out.");
  T('Follow-up email','email','Still need a roofing estimate?',"Hi {{first_name}},\n\nWe'd still love to help with your {{service}} needs. Reply to this email or text us to book a free inspection.\n\n{{business}}");
  const W=(name,trig,steps,stop)=>db.prepare('INSERT INTO workflows(org_id,name,trigger,steps,stop_on) VALUES(?,?,?,?,?)').run(orgId,name,trig,JSON.stringify(steps),JSON.stringify(stop));
  W('New lead: instant response + follow-up','lead_created',[
    {type:'message',channel:'sms',body:"Hi {{first_name}}, thanks for contacting {{business}}! We got your request about {{service}}. Can we schedule a free inspection? Reply with a good time or reply STOP to opt out."},
    {type:'message',channel:'email',subject:'Thanks for contacting {{business}}',body:"Hi {{first_name}},\n\nThanks for your enquiry about {{service}}. We'll be in touch shortly - or reply to this email to book an inspection."},
    {type:'delay',seconds:3600},{type:'message',channel:'sms',body:"Hi {{first_name}}, just checking in from {{business}}. Still need help with your roof? Reply here and we'll get you booked. Reply STOP to opt out."},
    {type:'delay',seconds:86400},{type:'condition',check:'has_email',onFail:'stop'},{type:'message',channel:'email',subject:'Still need a roofing estimate?',body:"Hi {{first_name}},\n\nWe'd still love to help with your {{service}} needs. Reply to book a free inspection.\n\n{{business}}"},
    {type:'delay',seconds:259200},{type:'status',value:'inactive'}],['replied','opted_out','booked','paused']);
  W('Appointment booked: confirmation','appointment_booked',[{type:'message',channel:'sms',body:"Your appointment with {{business}} is confirmed. We'll send a reminder beforehand. Reply STOP to opt out."},{type:'message',channel:'email',subject:'Appointment confirmed',body:"Hi {{first_name}}, your appointment with {{business}} is confirmed. We'll send a reminder beforehand."}],['opted_out']);
  W('Inbound reply: alert team','inbound_message',[{type:'notify',text:'{{name}} replied and needs attention'}],['opted_out']);
  for(const [n,d] of [['Free roof inspection',60],['Repair estimate',60],['Replacement consultation',90]])db.prepare('INSERT INTO services(org_id,name,duration_min) VALUES(?,?,?)').run(orgId,n,d);
  for(let wd=1;wd<=5;wd++)db.prepare('INSERT INTO availability(org_id,user_id,weekday,start,end) VALUES(?,?,?,?,?)').run(orgId,ownerId,wd,'08:00','17:00');
}
module.exports={subscriptionOk,PLANS,getOrg,getLead,httpErr,render,sendMessage,optOut,optIn,createLead,trigger,stopExecutions,slots,book,cancelAppt,reschedule,handleInbound,seedOrg,startRunner,tick,enqueue,roundRobin,nowLocal,fmtAppt,handlers,monthLeadCount};
