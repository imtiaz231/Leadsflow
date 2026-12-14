require('./env');
const express=require('express'),path=require('path'),crypto=require('crypto'),bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken');
const db=require('./db'),L=require('./lib'),E=require('./engine'),AI=require('./ai'),providers=require('./providers');
const {now,audit,rand}=L;
const PROD=process.env.NODE_ENV==='production';
if(PROD){const bad=[];if(!process.env.APP_SECRET||/change-me/.test(process.env.APP_SECRET)||process.env.APP_SECRET.length<24)bad.push('APP_SECRET');if(!process.env.JWT_SECRET||/change-me/.test(process.env.JWT_SECRET)||process.env.JWT_SECRET.length<24)bad.push('JWT_SECRET');if(!process.env.SUPERADMIN_PASSWORD||process.env.SUPERADMIN_PASSWORD==='admin12345'||process.env.SUPERADMIN_PASSWORD.length<10)bad.push('SUPERADMIN_PASSWORD');
  if(bad.length){console.error('\nRefusing to start in production with weak/default settings: '+bad.join(', ')+'. Set strong values in the environment (.env).\n');process.exit(1)}}
const app=express();
app.disable('x-powered-by');
if(process.env.TRUST_PROXY)app.set('trust proxy',process.env.TRUST_PROXY==='true'?1:process.env.TRUST_PROXY);
app.get('/healthz',(req,res)=>{try{db.prepare('SELECT 1').get();res.json({ok:true})}catch{res.status(500).json({ok:false})}});
app.use(express.json({limit:'200kb',verify:(req,res,buf)=>{req.rawBody=buf}}));
app.use(express.urlencoded({extended:false,limit:'100kb',verify:(req,res,buf)=>{req.rawBody=buf}}));
app.use((req,res,next)=>{res.set({'X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin'});if(PROD)res.set('Strict-Transport-Security','max-age=15552000; includeSubDomains');if(!req.path.startsWith('/form/'))res.set('X-Frame-Options','SAMEORIGIN');next()});
const JWT=process.env.JWT_SECRET||L.SECRET;
const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const hits=new Map();
const limit=(max,ms=60000)=>(req,res,next)=>{const k=req.ip+req.path,t=Date.now(),a=(hits.get(k)||[]).filter(x=>t-x<ms);if(a.length>=max)return res.status(429).json({error:'Too many requests, slow down'});a.push(t);hits.set(k,a);next()};
setInterval(()=>hits.clear(),600000).unref();
const sign=u=>jwt.sign({id:u.id},JWT,{expiresIn:'7d'});
const publicUser=u=>({id:u.id,org_id:u.org_id,email:u.email,name:u.name,role:u.role});
function auth(req,res,next){
  try{const {id}=jwt.verify((req.headers.authorization||'').replace('Bearer ',''),JWT);
    const u=db.prepare('SELECT u.*,o.status org_status FROM users u LEFT JOIN organizations o ON o.id=u.org_id WHERE u.id=? AND u.active=1').get(id);
    if(!u||u.org_status==='suspended')throw 0;req.user=u;req.org=u.org_id;next()}catch{res.status(401).json({error:'Unauthorized'})}
}
const tenant=(req,res,next)=>req.org?next():res.status(403).json({error:'Organization account required'});
const role=(...r)=>(req,res,next)=>r.includes(req.user.role)?next():res.status(403).json({error:'You do not have permission to do this'});
const T=[auth,tenant],ADMIN=[auth,tenant,role('owner','admin')];
const j=s=>{try{return JSON.parse(s)}catch{return null}};

/* ---------- auth ---------- */
app.post('/api/auth/register',limit(10),wrap((req,res)=>{
  const {business,name,email,password}=req.body||{};
  if(!business||!email||!password||password.length<8)return res.status(400).json({error:'Business name, email and a password of 8+ characters are required'});
  const em=L.normEmail(email);if(db.prepare('SELECT 1 FROM users WHERE email=?').get(em))return res.status(409).json({error:'Email already registered'});
  let slug=business.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'biz';if(db.prepare('SELECT 1 FROM organizations WHERE slug=?').get(slug))slug+='-'+rand(2);
  let user;db.transaction(()=>{
    const o=db.prepare('INSERT INTO organizations(name,slug,api_key,webhook_secret,created_at) VALUES(?,?,?,?,?)').run(business.slice(0,120),slug,'lf_'+rand(16),rand(24),now()).lastInsertRowid;
    const u=db.prepare('INSERT INTO users(org_id,email,password_hash,name,role,created_at) VALUES(?,?,?,?,?,?)').run(o,em,bcrypt.hashSync(password,10),name||'Owner','owner',now()).lastInsertRowid;
    db.prepare("INSERT INTO subscriptions(org_id,plan,status,renews_at) VALUES(?,?,?,?)").run(o,'founding','trialing',new Date(Date.now()+30*864e5).toISOString());
    E.seedOrg(o,u);audit(o,u,'org_created',{business});user=db.prepare('SELECT * FROM users WHERE id=?').get(u);
  })();
  res.json({token:sign(user),user:publicUser(user)});
}));
app.post('/api/auth/login',limit(15),wrap((req,res)=>{
  const u=db.prepare('SELECT u.*,o.status org_status FROM users u LEFT JOIN organizations o ON o.id=u.org_id WHERE u.email=? AND u.active=1').get(L.normEmail(req.body.email));
  if(!u||!bcrypt.compareSync(req.body.password||'',u.password_hash))return res.status(401).json({error:'Invalid email or password'});
  if(u.org_status==='suspended')return res.status(403).json({error:'Account suspended. Contact support.'});
  audit(u.org_id,u.id,'login',{});res.json({token:sign(u),user:publicUser(u)});
}));
app.post('/api/auth/forgot',limit(5),wrap(async(req,res)=>{
  const u=db.prepare('SELECT * FROM users WHERE email=?').get(L.normEmail(req.body.email));let dev;
  if(u){const t=rand(20);db.prepare('UPDATE users SET reset_token=?,reset_expires=? WHERE id=?').run(crypto.createHash('sha256').update(t).digest('hex'),Date.now()+3600e3,u.id);
    const link=`${(process.env.APP_URL||`${req.protocol}://${req.get('host')}`).replace(/\/+$/,'')}/#/reset?token=${t}`;audit(u.org_id,u.id,'password_reset_requested',{});
    const o=u.org_id?E.getOrg(u.org_id):{id:0,name:'LeadFlow'};await providers.send(o,'email',{to:u.email,subject:'Reset your LeadFlow password',body:`Reset your password: ${link}\nThis link expires in 1 hour.`});
    if(!PROD&&providers.status(o).email==='mock')dev=link}
  res.json({ok:true,message:'If that email exists, a reset link has been sent.',dev_reset_link:dev});
}));
app.post('/api/auth/reset',limit(10),wrap((req,res)=>{
  const {token,password}=req.body||{};if(!token||!password||password.length<8)return res.status(400).json({error:'Valid token and 8+ character password required'});
  const u=db.prepare('SELECT * FROM users WHERE reset_token=? AND reset_expires>?').get(crypto.createHash('sha256').update(token).digest('hex'),Date.now());
  if(!u)return res.status(400).json({error:'Reset link is invalid or expired'});
  db.prepare('UPDATE users SET password_hash=?,reset_token=NULL,reset_expires=NULL WHERE id=?').run(bcrypt.hashSync(password,10),u.id);audit(u.org_id,u.id,'password_reset',{});res.json({ok:true});
}));
app.get('/api/me',auth,(req,res)=>{const o=req.org?E.getOrg(req.org):null;res.json({user:publicUser(req.user),org:o&&{id:o.id,name:o.name,slug:o.slug,ai_enabled:o.ai_enabled}})});

/* ---------- leads / CRM ---------- */
const LEAD_FIELDS=['name','phone','email','service','location','status','assigned_to','urgency','source'];
const STATUSES=['new','contacted','qualified','booked','won','lost','inactive'];
app.get('/api/leads',T,(req,res)=>{
  const {q,status,source,assigned}=req.query;let sql='SELECT l.*,u.name assignee FROM leads l LEFT JOIN users u ON u.id=l.assigned_to WHERE l.org_id=?';const p=[req.org];
  if(q){sql+=' AND (l.name LIKE ? OR l.phone LIKE ? OR l.email LIKE ? OR l.location LIKE ?)';p.push(...Array(4).fill(`%${q}%`))}
  if(status){sql+=' AND l.status=?';p.push(status)}if(source){sql+=' AND l.source=?';p.push(source)}if(assigned){sql+=' AND l.assigned_to=?';p.push(assigned)}
  sql+=' ORDER BY l.created_at DESC LIMIT ? OFFSET ?';p.push(Math.min(+req.query.limit||100,500),+req.query.offset||0);res.json(db.prepare(sql).all(...p));
});
app.post('/api/leads',T,wrap((req,res)=>{const r=E.createLead(req.org,req.body,{source:req.body.source||'manual',userId:req.user.id,consent:!!req.body.consent});res.json(r)}));
const ownLead=(req,res)=>{const l=E.getLead(req.org,+req.params.id);if(!l)res.status(404).json({error:'Lead not found'});return l};
app.get('/api/leads/:id',T,(req,res)=>{
  const l=ownLead(req,res);if(!l)return;const a=[req.org,l.id];
  res.json({lead:l,activities:db.prepare('SELECT * FROM activities WHERE org_id=? AND lead_id=? ORDER BY id DESC LIMIT 200').all(...a).map(x=>({...x,data:j(x.data)})),
    messages:db.prepare('SELECT * FROM messages WHERE org_id=? AND lead_id=? ORDER BY id').all(...a),
    appointments:db.prepare('SELECT a.*,s.name service,u.name staff FROM appointments a LEFT JOIN services s ON s.id=a.service_id LEFT JOIN users u ON u.id=a.staff_id WHERE a.org_id=? AND a.lead_id=? ORDER BY a.start_ts DESC').all(...a),
    executions:db.prepare('SELECT e.id,e.status,e.stop_reason,w.name FROM workflow_executions e JOIN workflows w ON w.id=e.workflow_id WHERE e.org_id=? AND e.lead_id=? ORDER BY e.id DESC').all(...a)});
});
app.patch('/api/leads/:id',T,wrap((req,res)=>{
  const l=ownLead(req,res);if(!l)return;const up={};
  for(const k of LEAD_FIELDS)if(k in req.body)up[k]=k==='phone'?L.normPhone(req.body[k]):k==='email'?L.normEmail(req.body[k]):req.body[k]||null;
  if(up.status&&!STATUSES.includes(up.status))return res.status(400).json({error:'Invalid status'});
  if(up.assigned_to&&!db.prepare('SELECT 1 FROM users WHERE id=? AND org_id=?').get(up.assigned_to,req.org))return res.status(400).json({error:'Invalid assignee'});
  if('sms_consent' in req.body){up.sms_consent=req.body.sms_consent?1:0;db.prepare("INSERT INTO consents(org_id,lead_id,channel,granted,source,created_at) VALUES(?,?,'sms',?,?,?)").run(req.org,l.id,up.sms_consent,'staff:'+req.user.id,now())}
  const ks=Object.keys(up);if(!ks.length)return res.json(l);
  db.prepare(`UPDATE leads SET ${ks.map(k=>k+'=?').join(',')},updated_at=? WHERE id=? AND org_id=?`).run(...Object.values(up),now(),l.id,req.org);
  if(up.status&&up.status!==l.status){L.activity(req.org,l.id,'status_changed',{from:l.status,to:up.status,by:req.user.name});if(['booked','won','lost','inactive'].includes(up.status))E.stopExecutions(req.org,l.id,'booked');E.trigger(req.org,'status_changed',l.id)}
  if('assigned_to' in up)L.activity(req.org,l.id,'assigned',{to:up.assigned_to,by:req.user.name});
  res.json(E.getLead(req.org,l.id));
}));
app.delete('/api/leads/:id',ADMIN,(req,res)=>{const l=ownLead(req,res);if(!l)return;db.transaction(()=>{for(const t of ['activities','messages','appointments','consents','workflow_executions'])db.prepare(`DELETE FROM ${t} WHERE org_id=? AND lead_id=?`).run(req.org,l.id);db.prepare('DELETE FROM leads WHERE id=? AND org_id=?').run(l.id,req.org)})();audit(req.org,req.user.id,'lead_deleted',{id:l.id});res.json({ok:true})});
app.post('/api/leads/:id/notes',T,(req,res)=>{const l=ownLead(req,res);if(!l)return;if(!req.body.text)return res.status(400).json({error:'Note text required'});L.activity(req.org,l.id,'note',{text:String(req.body.text).slice(0,2000),by:req.user.name});res.json({ok:true})});
app.post('/api/leads/:id/calls',T,(req,res)=>{const l=ownLead(req,res);if(!l)return;const out=['answered','no_answer','voicemail','wrong_number','callback_requested'];if(!out.includes(req.body.outcome))return res.status(400).json({error:'Outcome must be one of: '+out.join(', ')});
  L.activity(req.org,l.id,'call',{outcome:req.body.outcome,notes:String(req.body.notes||'').slice(0,1000),by:req.user.name});if(!l.first_response_at&&req.body.outcome==='answered')db.prepare("UPDATE leads SET first_response_at=?,status=CASE WHEN status='new' THEN 'contacted' ELSE status END,updated_at=? WHERE id=?").run(now(),now(),l.id);res.json({ok:true})});
app.post('/api/leads/:id/pause',T,(req,res)=>{const l=ownLead(req,res);if(!l)return;const p=req.body.paused?1:0;db.prepare('UPDATE leads SET automation_paused=?,updated_at=? WHERE id=?').run(p,now(),l.id);L.activity(req.org,l.id,p?'automation_paused':'automation_resumed',{by:req.user.name});res.json({ok:true,paused:p})});
app.post('/api/leads/:id/messages',T,wrap(async(req,res)=>{
  const l=ownLead(req,res);if(!l)return;const {channel,body,subject}=req.body;if(!['sms','email'].includes(channel)||!body)return res.status(400).json({error:'Channel and message body required'});
  const r=await E.sendMessage({orgId:req.org,leadId:l.id,channel,body,subject,sender:'human'});
  if(r.ok){db.prepare('UPDATE leads SET automation_paused=1 WHERE id=? AND org_id=?').run(l.id,req.org);L.activity(req.org,l.id,'automation_paused',{by:'human takeover'});E.stopExecutions(req.org,l.id,'paused',true)}
  res.status(r.ok?200:422).json(r.ok?r:{error:r.reason});
}));
app.post('/api/leads/:id/simulate-inbound',T,wrap(async(req,res)=>{const l=ownLead(req,res);if(!l)return;res.json(await E.handleInbound(req.org,l.id,req.body.channel||'sms',req.body.body))}));
app.get('/api/leads/:id/ai',T,wrap(async(req,res)=>{const l=ownLead(req,res);if(!l)return;const msgs=db.prepare('SELECT * FROM messages WHERE org_id=? AND lead_id=? ORDER BY id DESC LIMIT 20').all(req.org,l.id).reverse(),o=E.getOrg(req.org);
  res.json({summary:await AI.summary(o,l,msgs),draft:await AI.draft(o,l,msgs)||(AI.faqAnswer(o,(msgs.filter(m=>m.direction==='in').pop()||{}).body||'')||'Thanks for reaching out! When would be a good time for a free roof inspection?')})}));
app.get('/api/conversations',T,(req,res)=>res.json(db.prepare(`SELECT l.id,l.name,l.phone,l.email,l.status,l.automation_paused,m.body last_body,m.direction last_direction,m.created_at last_at,m.channel last_channel FROM leads l JOIN messages m ON m.id=(SELECT MAX(id) FROM messages WHERE lead_id=l.id AND org_id=l.org_id) WHERE l.org_id=? ORDER BY m.id DESC LIMIT 200`).all(req.org)));

/* ---------- appointments ---------- */
app.get('/api/services',T,(req,res)=>res.json(db.prepare('SELECT * FROM services WHERE org_id=? AND active=1').all(req.org)));
app.post('/api/services',ADMIN,(req,res)=>{const {name,duration_min}=req.body;if(!name)return res.status(400).json({error:'Name required'});db.prepare('INSERT INTO services(org_id,name,duration_min) VALUES(?,?,?)').run(req.org,name,Math.max(15,+duration_min||60));res.json({ok:true})});
app.delete('/api/services/:id',ADMIN,(req,res)=>{db.prepare('UPDATE services SET active=0 WHERE id=? AND org_id=?').run(req.params.id,req.org);res.json({ok:true})});
app.get('/api/availability',T,(req,res)=>res.json(db.prepare('SELECT a.*,u.name staff FROM availability a JOIN users u ON u.id=a.user_id WHERE a.org_id=? ORDER BY a.user_id,a.weekday').all(req.org)));
app.put('/api/availability/:userId',T,(req,res)=>{
  const uid=+req.params.userId;if(!['owner','admin'].includes(req.user.role)&&uid!==req.user.id)return res.status(403).json({error:'Forbidden'});
  if(!db.prepare('SELECT 1 FROM users WHERE id=? AND org_id=?').get(uid,req.org))return res.status(404).json({error:'User not found'});
  const rows=(req.body.rows||[]).filter(r=>r.weekday>=0&&r.weekday<=6&&/^\d\d:\d\d$/.test(r.start)&&/^\d\d:\d\d$/.test(r.end)&&r.start<r.end);
  db.transaction(()=>{db.prepare('DELETE FROM availability WHERE org_id=? AND user_id=?').run(req.org,uid);for(const r of rows)db.prepare('INSERT INTO availability(org_id,user_id,weekday,start,end) VALUES(?,?,?,?,?)').run(req.org,uid,r.weekday,r.start,r.end)})();
  audit(req.org,req.user.id,'availability_updated',{user:uid});res.json({ok:true});
});
app.get('/api/slots',T,wrap((req,res)=>res.json(E.slots(req.org,+req.query.service_id,String(req.query.date)))));
app.get('/api/appointments',T,(req,res)=>res.json(db.prepare(`SELECT a.*,l.name lead_name,l.phone,s.name service,u.name staff FROM appointments a JOIN leads l ON l.id=a.lead_id LEFT JOIN services s ON s.id=a.service_id LEFT JOIN users u ON u.id=a.staff_id WHERE a.org_id=? AND a.status IN ('scheduled','cancelled') ORDER BY a.start_ts DESC LIMIT 200`).all(req.org)));
app.post('/api/appointments',T,wrap((req,res)=>{if(!E.getLead(req.org,+req.body.lead_id))return res.status(404).json({error:'Lead not found'});res.json(E.book(req.org,{lead_id:+req.body.lead_id,service_id:+req.body.service_id,staff_id:req.body.staff_id?+req.body.staff_id:null,start:req.body.start},'staff:'+req.user.name))}));
app.post('/api/appointments/:id/cancel',T,wrap((req,res)=>{E.cancelAppt(req.org,+req.params.id);res.json({ok:true})}));
app.post('/api/appointments/:id/reschedule',T,wrap((req,res)=>res.json(E.reschedule(req.org,+req.params.id,req.body.start))));

/* ---------- automation ---------- */
app.get('/api/workflows',T,(req,res)=>res.json(db.prepare('SELECT * FROM workflows WHERE org_id=?').all(req.org).map(w=>({...w,steps:j(w.steps),stop_on:j(w.stop_on)}))));
const STEP_TYPES=['message','delay','condition','assign','status','notify'];
app.put('/api/workflows/:id',ADMIN,(req,res)=>{
  const w=db.prepare('SELECT * FROM workflows WHERE id=? AND org_id=?').get(req.params.id,req.org);if(!w)return res.status(404).json({error:'Workflow not found'});
  const {name,active,steps,stop_on}=req.body;
  if(steps&&(!Array.isArray(steps)||steps.length>30||steps.some(s=>!STEP_TYPES.includes(s.type))))return res.status(400).json({error:'Steps must be a list of valid step types: '+STEP_TYPES.join(', ')});
  if(steps&&steps.some(s=>s.type==='assign'&&s.user_id&&!db.prepare('SELECT 1 FROM users WHERE id=? AND org_id=?').get(s.user_id,req.org)))return res.status(400).json({error:'Invalid assignee in workflow step'});
  db.prepare('UPDATE workflows SET name=?,active=?,steps=?,stop_on=? WHERE id=?').run(name||w.name,active===undefined?w.active:active?1:0,steps?JSON.stringify(steps):w.steps,stop_on?JSON.stringify(stop_on):w.stop_on,w.id);audit(req.org,req.user.id,'workflow_updated',{id:w.id});res.json({ok:true});
});
app.get('/api/executions',T,(req,res)=>res.json(db.prepare('SELECT e.*,w.name workflow,l.name lead FROM workflow_executions e JOIN workflows w ON w.id=e.workflow_id JOIN leads l ON l.id=e.lead_id WHERE e.org_id=? ORDER BY e.id DESC LIMIT 100').all(req.org).map(e=>({...e,log:j(e.log)}))));
app.get('/api/templates',T,(req,res)=>res.json(db.prepare('SELECT * FROM templates WHERE org_id=?').all(req.org)));
app.post('/api/templates',ADMIN,(req,res)=>{const {name,channel,subject,body}=req.body;if(!name||!body||!['sms','email'].includes(channel))return res.status(400).json({error:'Name, channel and body required'});db.prepare('INSERT INTO templates(org_id,name,channel,subject,body) VALUES(?,?,?,?,?)').run(req.org,name,channel,subject||'',body);res.json({ok:true})});
app.delete('/api/templates/:id',ADMIN,(req,res)=>{db.prepare('DELETE FROM templates WHERE id=? AND org_id=?').run(req.params.id,req.org);res.json({ok:true})});

/* ---------- org settings, AI, team, integrations, billing ---------- */
app.get('/api/org',T,(req,res)=>{const o=E.getOrg(req.org);if(req.user.role==='agent'){delete o.api_key;delete o.webhook_secret}res.json(o)});
app.put('/api/org',ADMIN,(req,res)=>{const o=E.getOrg(req.org),b=req.body,f=['name','phone','address','timezone','business_hours','service_areas','faqs'];
  db.prepare(`UPDATE organizations SET ${f.map(k=>k+'=?').join(',')},ai_enabled=? WHERE id=?`).run(...f.map(k=>b[k]===undefined?o[k]:b[k]),b.ai_enabled===undefined?o.ai_enabled:b.ai_enabled?1:0,req.org);audit(req.org,req.user.id,'org_updated',{});res.json({ok:true})});
app.post('/api/ai/test',T,(req,res)=>{const o=E.getOrg(req.org),a=AI.analyze(req.body.text);const act={stop:'Opt the lead out',start:'Opt the lead back in',human:'Escalate to a human',slot:'Book the offered slot',price:'Escalate (AI never quotes prices)',warranty:'Escalate (AI never makes warranty/licensing claims)',booking:'Offer real available time slots',hours:'Answer from business hours',area:'Answer from service areas'}[a.intent];
  const faq=AI.faqAnswer(o,req.body.text);res.json({analysis:a,action:act||(faq?'Answer from approved FAQ':'Ask a qualifying question'),faq})});
app.get('/api/team',T,(req,res)=>res.json(db.prepare('SELECT id,name,email,role,active FROM users WHERE org_id=?').all(req.org)));
app.post('/api/team',ADMIN,wrap((req,res)=>{
  const {name,email,password,role:r}=req.body;if(!email||!password||password.length<8||!['admin','agent'].includes(r))return res.status(400).json({error:'Email, 8+ char password and role (admin/agent) required'});
  const sub=db.prepare('SELECT plan FROM subscriptions WHERE org_id=?').get(req.org),plan=E.PLANS[sub&&sub.plan]||E.PLANS.founding;
  if(db.prepare('SELECT COUNT(*) c FROM users WHERE org_id=? AND active=1').get(req.org).c>=plan.users)return res.status(402).json({error:`User limit (${plan.users}) reached for the ${plan.name} plan`});
  if(db.prepare('SELECT 1 FROM users WHERE email=?').get(L.normEmail(email)))return res.status(409).json({error:'Email already in use'});
  const id=db.prepare('INSERT INTO users(org_id,email,password_hash,name,role,created_at) VALUES(?,?,?,?,?,?)').run(req.org,L.normEmail(email),bcrypt.hashSync(password,10),name||email,r,now()).lastInsertRowid;
  for(let wd=1;wd<=5;wd++)db.prepare('INSERT INTO availability(org_id,user_id,weekday,start,end) VALUES(?,?,?,?,?)').run(req.org,id,wd,'08:00','17:00');
  audit(req.org,req.user.id,'user_created',{id,role:r});res.json({ok:true,id});
}));
app.patch('/api/team/:id',ADMIN,(req,res)=>{const u=db.prepare('SELECT * FROM users WHERE id=? AND org_id=?').get(req.params.id,req.org);if(!u||u.role==='owner')return res.status(400).json({error:'Cannot modify this user'});
  if(req.body.role&&['admin','agent'].includes(req.body.role))db.prepare('UPDATE users SET role=? WHERE id=?').run(req.body.role,u.id);if(req.body.active!==undefined)db.prepare('UPDATE users SET active=? WHERE id=?').run(req.body.active?1:0,u.id);audit(req.org,req.user.id,'user_updated',{id:u.id,...req.body});res.json({ok:true})});
app.get('/api/integrations',ADMIN,(req,res)=>{const o=E.getOrg(req.org),out={status:providers.status(o)};for(const p of ['twilio','resend']){const c=providers.cfg(req.org,p);out[p]=Object.fromEntries(Object.entries(c).map(([k,v])=>[k,k==='from'?v:v?'••••'+String(v).slice(-4):'']))}res.json(out)});
app.put('/api/integrations/:provider',ADMIN,(req,res)=>{const p=req.params.provider;if(!['twilio','resend'].includes(p))return res.status(400).json({error:'Unknown provider'});
  const old=providers.cfg(req.org,p),n={...old};for(const [k,v] of Object.entries(req.body))if(v&&!String(v).startsWith('••••'))n[k]=String(v);
  db.prepare('INSERT INTO integrations(org_id,provider,config,updated_at) VALUES(?,?,?,?) ON CONFLICT(org_id,provider) DO UPDATE SET config=excluded.config,updated_at=excluded.updated_at').run(req.org,p,L.enc(JSON.stringify(n)),now());audit(req.org,req.user.id,'integration_updated',{provider:p});res.json({ok:true})});
app.get('/api/billing',T,(req,res)=>{const s=db.prepare('SELECT * FROM subscriptions WHERE org_id=?').get(req.org);res.json({subscription:{plan:s.plan,status:s.status,renews_at:s.renews_at,cancel_at_period_end:s.cancel_at_period_end,has_billing_account:!!s.stripe_customer_id,active:E.subscriptionOk(req.org)},plan:E.PLANS[s.plan],plans:E.PLANS,usage:{leads:E.monthLeadCount(req.org),users:db.prepare('SELECT COUNT(*) c FROM users WHERE org_id=? AND active=1').get(req.org).c,messages:db.prepare("SELECT COUNT(*) c FROM messages WHERE org_id=? AND direction='out' AND created_at>=?").get(req.org,new Date(new Date().getFullYear(),new Date().getMonth(),1).toISOString()).c}})});
const BL=require('./billing');
app.get('/api/billing/config',T,(req,res)=>res.json({stripe:BL.configured(),demo_switching:!BL.configured()&&!PROD}));
app.post('/api/billing/checkout',[auth,tenant,role('owner')],wrap(async(req,res)=>{if(!BL.configured())return res.status(503).json({error:'Online payments are not configured yet. Ask the platform admin to add the Stripe keys.'});res.json(await BL.createCheckout(E.PLANS,req))}));
app.post('/api/billing/portal',[auth,tenant,role('owner')],wrap(async(req,res)=>{if(!BL.configured())return res.status(503).json({error:'Online payments are not configured yet.'});res.json(await BL.createPortal(req))}));
// Free plan switching only exists for local demos (no Stripe keys, not production). Real money always goes through Checkout.
app.post('/api/billing/plan',[auth,tenant,role('owner')],(req,res)=>{
  if(BL.configured()||PROD)return res.status(400).json({error:'Use secure checkout to change plans'});
  if(!E.PLANS[req.body.plan])return res.status(400).json({error:'Unknown plan'});db.prepare("UPDATE subscriptions SET plan=?,status='active' WHERE org_id=?").run(req.body.plan,req.org);audit(req.org,req.user.id,'plan_changed',{plan:req.body.plan,demo:true});res.json({ok:true})});
app.post('/api/webhooks/stripe',wrap(async(req,res)=>{
  const secret=process.env.STRIPE_WEBHOOK_SECRET;if(!secret)return res.status(503).json({error:'Stripe webhook secret not configured'});
  if(!BL.verifySignature(req.rawBody||Buffer.alloc(0),req.get('stripe-signature'),secret))return res.status(400).json({error:'Invalid signature'});
  try{res.json(await BL.handleEvent(E.PLANS,req.body))}catch(e){console.error('stripe webhook',e.message);res.status(500).json({error:'Webhook handling failed'})} // 500 makes Stripe retry
}));
app.get('/api/audit',ADMIN,(req,res)=>res.json(db.prepare('SELECT a.*,u.name user FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id WHERE a.org_id=? ORDER BY a.id DESC LIMIT 200').all(req.org).map(a=>({...a,detail:j(a.detail)}))));
app.get('/api/notifications',T,(req,res)=>res.json({unread:db.prepare('SELECT COUNT(*) c FROM notifications WHERE org_id=? AND read=0').get(req.org).c,items:db.prepare('SELECT * FROM notifications WHERE org_id=? ORDER BY id DESC LIMIT 30').all(req.org)}));
app.post('/api/notifications/read',T,(req,res)=>{db.prepare('UPDATE notifications SET read=1 WHERE org_id=?').run(req.org);res.json({ok:true})});

/* ---------- analytics ---------- */
app.get('/api/analytics',T,(req,res)=>{
  const to=req.query.to?new Date(req.query.to+'T23:59:59Z'):new Date(),from=req.query.from?new Date(req.query.from+'T00:00:00Z'):new Date(to.getTime()-30*864e5);
  const p=[req.org,from.toISOString(),to.toISOString()],w='org_id=? AND created_at>=? AND created_at<=?',c=(sql,...x)=>db.prepare(sql).get(...p,...x).c;
  const total=c(`SELECT COUNT(*) c FROM leads WHERE ${w}`),contacted=c(`SELECT COUNT(*) c FROM leads WHERE ${w} AND first_response_at IS NOT NULL`),qualified=c(`SELECT COUNT(*) c FROM leads WHERE ${w} AND status IN ('qualified','booked','won')`);
  const appts=c(`SELECT COUNT(*) c FROM appointments WHERE ${w}`),won=c(`SELECT COUNT(*) c FROM leads WHERE ${w} AND status='won'`);
  const rt=db.prepare(`SELECT AVG((julianday(first_response_at)-julianday(created_at))*1440) m FROM leads WHERE ${w} AND first_response_at IS NOT NULL`).get(...p).m;
  res.json({from:from.toISOString().slice(0,10),to:to.toISOString().slice(0,10),total,contacted,contacted_pct:total?Math.round(contacted/total*100):0,qualified,appointments:appts,won,conversion_pct:total?Math.round(appts/total*100):0,avg_response_min:rt==null?null:Math.round(rt*10)/10,
    messages_out:c(`SELECT COUNT(*) c FROM messages WHERE ${w} AND direction='out'`),followups:c(`SELECT COUNT(*) c FROM messages WHERE ${w} AND sender='automation'`),
    by_source:db.prepare(`SELECT source,COUNT(*) n,SUM(status IN ('booked','won')) booked FROM leads WHERE ${w} GROUP BY source ORDER BY n DESC`).all(...p),
    by_status:db.prepare(`SELECT status,COUNT(*) n FROM leads WHERE ${w} GROUP BY status`).all(...p),
    daily:db.prepare(`SELECT substr(created_at,1,10) d,COUNT(*) n FROM leads WHERE ${w} GROUP BY d ORDER BY d`).all(...p)});
});

/* ---------- public lead capture + webhooks ---------- */
const cors=(req,res,next)=>{res.set({'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type,x-api-key,x-signature'});req.method==='OPTIONS'?res.sendStatus(204):next()};
app.all('/api/public/leads/:slug',cors,limit(10),wrap((req,res)=>{
  if(req.method!=='POST')return res.sendStatus(405);const o=db.prepare("SELECT * FROM organizations WHERE slug=? AND status='active'").get(req.params.slug);if(!o)return res.status(404).json({error:'Unknown form'});
  const b=req.body||{};if(b.website)return res.json({ok:true}); // honeypot
  if(!b.name||(!b.phone&&!b.email))return res.status(400).json({error:'Name and a phone or email are required'});
  const r=E.createLead(o.id,{name:b.name,phone:b.phone,email:b.email,service:b.service,location:b.location,message:b.message},{source:'web_form',consent:!!b.consent});res.json({ok:true,duplicate:r.duplicate});
}));
function verifyWebhook(req,res){
  const o=db.prepare("SELECT * FROM organizations WHERE api_key=? AND status='active'").get(req.get('x-api-key')||'');if(!o){res.status(401).json({error:'Invalid API key'});return null}
  const sig=req.get('x-signature')||'',exp=crypto.createHmac('sha256',o.webhook_secret).update(req.rawBody||'').digest('hex');
  if(sig.length!==exp.length||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(exp))){res.status(401).json({error:'Invalid signature'});return null}return o;
}
app.post('/api/webhooks/leads',limit(120),wrap((req,res)=>{const o=verifyWebhook(req,res);if(!o)return;const b=req.body||{};
  const r=E.createLead(o.id,b,{source:b.source||'api',consent:!!b.consent});res.json({ok:true,lead_id:r.lead.id,duplicate:r.duplicate})}));
app.post('/api/webhooks/inbound',limit(240),wrap(async(req,res)=>{const o=verifyWebhook(req,res);if(!o)return;const {from,channel='sms',body}=req.body||{};
  res.json({ok:true,result:await inboundFor(o,from,channel,body)})}));
async function inboundFor(o,from,channel,body){
  const ph=L.normPhone(from),em=L.normEmail(from);let l=db.prepare('SELECT * FROM leads WHERE org_id=? AND ((phone IS NOT NULL AND phone=?) OR (email IS NOT NULL AND email=?))').get(o.id,ph,em);
  if(!l)l=E.createLead(o.id,{name:'',phone:ph,email:em&&em.includes('@')?em:null},{source:'inbound'}).lead;
  return E.handleInbound(o.id,l.id,channel,body);
}
// Real Twilio two-way SMS: point your Twilio number's "A message comes in" webhook to /api/webhooks/twilio/<business-slug>
const absUrl=req=>(process.env.APP_URL||`${req.protocol}://${req.get('host')}`).replace(/\/+$/,'')+req.originalUrl;
function twilioOrg(req,res){
  const o=db.prepare("SELECT * FROM organizations WHERE slug=? AND status='active'").get(req.params.slug);if(!o){res.status(404).type('text/plain').send('Unknown');return null}
  const token=providers.twilioToken(o),sig=req.get('x-twilio-signature')||'';
  if(!token){res.status(503).type('text/plain').send('Twilio not configured');return null}
  const data=Object.keys(req.body||{}).sort().reduce((a,k)=>a+k+req.body[k],''),exp=crypto.createHmac('sha1',token).update(absUrl(req)+data).digest('base64');
  if(sig.length!==exp.length||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(exp))){res.status(403).type('text/plain').send('Invalid signature');return null}
  return o;
}
app.post('/api/webhooks/twilio/:slug',limit(240),wrap(async(req,res)=>{const o=twilioOrg(req,res);if(!o)return;const {From,Body}=req.body||{};
  if(From&&Body!==undefined)await inboundFor(o,From,'sms',Body);res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>')}));
app.post('/api/webhooks/twilio-status/:slug',limit(480),wrap((req,res)=>{const o=twilioOrg(req,res);if(!o)return;const {MessageSid,MessageStatus}=req.body||{};
  const st={delivered:'delivered',sent:'sent',failed:'failed',undelivered:'failed'}[MessageStatus];if(MessageSid&&st)db.prepare('UPDATE messages SET status=? WHERE org_id=? AND provider_id=?').run(st,o.id,MessageSid);res.sendStatus(204)}));
// One-click email unsubscribe (CAN-SPAM). GET only shows a confirmation page so mail scanners cannot unsubscribe people by accident.
const unsubPage=(msg,btn)=>`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Unsubscribe</title><body style="font:16px system-ui,sans-serif;max-width:420px;margin:60px auto;padding:0 16px;text-align:center"><p>${msg}</p>${btn||''}</body>`;
const unsubOk=req=>{const l=E.getLead(+req.params.org,+req.params.lead);return l&&L.unsubSig(l.org_id,l.id)===req.params.sig?l:null};
app.get('/unsubscribe/:org/:lead/:sig',(req,res)=>{const l=unsubOk(req);res.type('html').send(l?unsubPage('Unsubscribe from messages from '+L.esc(E.getOrg(l.org_id).name)+'?',`<form method=post><button style="padding:12px 20px;font:inherit;cursor:pointer">Yes, unsubscribe me</button></form>`):unsubPage('This link is not valid.'))});
app.post('/unsubscribe/:org/:lead/:sig',express.urlencoded({extended:false}),(req,res)=>{const l=unsubOk(req);if(l)E.optOut(l.org_id,l,'email_unsubscribe_link');res.type('html').send(l?unsubPage('You have been unsubscribed. You will not receive further messages.'):unsubPage('This link is not valid.'))});
app.get('/form/:slug',(req,res)=>{
  const o=db.prepare("SELECT * FROM organizations WHERE slug=?").get(req.params.slug);if(!o)return res.sendStatus(404);
  const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  res.type('html').send(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Request an estimate</title><style>body{font:15px system-ui,sans-serif;margin:0;padding:16px;color:#1b2430}label{display:block;margin:10px 0 4px;font-weight:600}input,select,textarea{width:100%;box-sizing:border-box;padding:10px;border:1px solid #b9c2cf;border-radius:6px;font:inherit}button{margin-top:14px;padding:12px 18px;border:0;border-radius:6px;background:#1f5eff;color:#fff;font:inherit;font-weight:600;cursor:pointer}.c{display:flex;gap:8px;font-weight:400;font-size:13px}.c input{width:auto}#ok{display:none;padding:14px;background:#e6f6ec;border-radius:6px}.hp{position:absolute;left:-9999px}</style>
<h2 style="margin-top:0">Get a free roofing estimate from ${esc(o.name)}</h2><form id=f><label>Name<input name=name required></label><label>Phone<input name=phone type=tel></label><label>Email<input name=email type=email></label><label>ZIP / city<input name=location></label><label>What do you need?<select name=service><option>Roof repair</option><option>Leak repair</option><option>Roof replacement</option><option>Storm damage</option><option>Roof inspection</option></select></label><label>Details<textarea name=message rows=3></textarea></label><input class=hp name=website tabindex=-1 autocomplete=off><label class=c><input type=checkbox name=consent> I agree to receive text messages and emails from ${esc(o.name)} about my request. Msg &amp; data rates may apply. Reply STOP to opt out.</label><button>Request estimate</button></form><div id=ok>Thanks! We'll be in touch shortly.</div>
<script>f.onsubmit=async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(f));d.consent=f.consent.checked;const r=await fetch('/api/public/leads/${esc(o.slug)}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)});if(r.ok){f.style.display='none';ok.style.display='block'}else alert((await r.json()).error)}</script>`);
});

/* ---------- super admin ---------- */
const SA=[auth,role('superadmin')];
app.get('/api/admin/overview',SA,(req,res)=>{const q=s=>db.prepare(s).get().c;res.json({orgs:q('SELECT COUNT(*) c FROM organizations'),users:q('SELECT COUNT(*) c FROM users'),leads:q('SELECT COUNT(*) c FROM leads'),messages:q('SELECT COUNT(*) c FROM messages'),jobs_pending:q("SELECT COUNT(*) c FROM jobs WHERE status='pending'"),jobs_failed:q("SELECT COUNT(*) c FROM jobs WHERE status='failed'"),mrr:db.prepare("SELECT plan FROM subscriptions WHERE status IN ('active','trialing')").all().reduce((a,s)=>a+(E.PLANS[s.plan]?.price||0),0),
  orgs_list:db.prepare("SELECT o.id,o.name,o.slug,o.status,o.created_at,s.plan,s.status sub_status,(SELECT COUNT(*) FROM leads WHERE org_id=o.id) leads,(SELECT COUNT(*) FROM users WHERE org_id=o.id) users FROM organizations o LEFT JOIN subscriptions s ON s.org_id=o.id ORDER BY o.id DESC").all(),
  failed_jobs:db.prepare("SELECT id,org_id,type,last_error,attempts FROM jobs WHERE status='failed' ORDER BY id DESC LIMIT 20").all(),audit:db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 30').all()})});
app.post('/api/admin/orgs/:id',SA,(req,res)=>{const {status,plan}=req.body;if(status&&['active','suspended'].includes(status))db.prepare('UPDATE organizations SET status=? WHERE id=?').run(status,req.params.id);if(plan&&E.PLANS[plan])db.prepare("UPDATE subscriptions SET plan=? WHERE org_id=?").run(plan,req.params.id);audit(+req.params.id,req.user.id,'admin_org_update',req.body);res.json({ok:true})});
app.post('/api/admin/jobs/:id/retry',SA,(req,res)=>{db.prepare("UPDATE jobs SET status='pending',attempts=0,run_at=? WHERE id=? AND status='failed'").run(Date.now(),req.params.id);res.json({ok:true})});

/* ---------- static + errors ---------- */
app.use(express.static(path.join(__dirname,'..','public')));
app.use('/api',(req,res)=>res.status(404).json({error:'Not found'}));
app.use((e,req,res,next)=>{if(e.status)return res.status(e.status).json({error:e.message});if(e.type==='entity.parse.failed')return res.status(400).json({error:'Invalid JSON'});console.error(e);res.status(500).json({error:'Internal server error'})});

function ensureSuperAdmin(){const em=L.normEmail(process.env.SUPERADMIN_EMAIL||'admin@leadflow.local');if(!db.prepare('SELECT 1 FROM users WHERE email=?').get(em))db.prepare("INSERT INTO users(org_id,email,password_hash,name,role,created_at) VALUES(NULL,?,?,'Platform Admin','superadmin',?)").run(em,bcrypt.hashSync(process.env.SUPERADMIN_PASSWORD||'admin12345',10),now())}
ensureSuperAdmin();
module.exports=app;
if(require.main===module){const port=+process.env.PORT||3000;app.listen(port,()=>{E.startRunner();console.log(`\n  LeadFlow running → http://localhost:${port}\n  Demo owner login: owner@demo.com / demo12345 (run \`npm run seed\` once)\n  Super admin: ${process.env.SUPERADMIN_EMAIL||'admin@leadflow.local'}  → /#/admin\n`)})}
