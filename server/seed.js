require('./env');const bcrypt=require('bcryptjs'),db=require('./db'),L=require('./lib'),E=require('./engine');
if(db.prepare("SELECT 1 FROM users WHERE email='owner@demo.com'").get()){console.log('Demo data already present.');process.exit(0)}
process.env.QUIET='1';
const o=db.prepare("INSERT INTO organizations(name,slug,api_key,webhook_secret,phone,address,service_areas,faqs,created_at) VALUES('Demo Roofing Co','demo-roofing','lf_demo_key_123456','demo_webhook_secret','+15125550100','100 Main St, Austin TX','Austin, Round Rock, Cedar Park (ZIP 78701-78759)',?,?)").run('Do you offer free inspections?|Yes - we offer free roof inspections and written estimates.\nWhat payment options are there?|We accept cards, checks and offer financing through approved partners; ask our team for details.',L.now()).lastInsertRowid;
const u=db.prepare("INSERT INTO users(org_id,email,password_hash,name,role,created_at) VALUES(?,?,?,?,?,?)").run(o,'owner@demo.com',bcrypt.hashSync('demo12345',10),'Dana Owner','owner',L.now()).lastInsertRowid;
db.prepare("INSERT INTO subscriptions(org_id,plan,status,renews_at) VALUES(?,?,?,?)").run(o,'founding','active',new Date(Date.now()+30*864e5).toISOString());
E.seedOrg(o,u);
const a=db.prepare("INSERT INTO users(org_id,email,password_hash,name,role,created_at) VALUES(?,?,?,?,?,?)").run(o,'agent@demo.com',bcrypt.hashSync('demo12345',10),'Sam Agent','agent',L.now()).lastInsertRowid;
for(let wd=1;wd<=5;wd++)db.prepare('INSERT INTO availability(org_id,user_id,weekday,start,end) VALUES(?,?,?,?,?)').run(o,a,wd,'09:00','16:00');
db.prepare("UPDATE workflows SET active=0 WHERE org_id=? AND trigger='lead_created'").run(o); // keep seeded demo leads quiet; re-enable under Automation
for(const [n,p,e,s,svc,loc,st] of [['Maria Lopez','5125550111','maria@example.com','google_ads','roof repair','78704','new'],['Tom Becker','5125550122','tom@example.com','web_form','storm damage','78613','contacted'],['Priya Shah','5125550133','priya@example.com','referral','roof replacement','78759','qualified']]){
  const r=E.createLead(o,{name:n,phone:p,email:e,service:svc,location:loc},{source:s,consent:true,userId:u});db.prepare('UPDATE leads SET status=? WHERE id=?').run(st,r.lead.id)}
db.prepare("UPDATE workflows SET active=1 WHERE org_id=? AND trigger='lead_created'").run(o);
console.log('Seeded demo org. Login: owner@demo.com / demo12345  (agent@demo.com / demo12345)\nWebhook API key: lf_demo_key_123456  secret: demo_webhook_secret');
