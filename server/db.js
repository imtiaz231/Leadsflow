// Uses Node's built-in SQLite (node:sqlite, Node 22.5+) - no native compilation / Visual Studio needed.
const path=require('path'),fs=require('fs');
let DatabaseSync;try{({DatabaseSync}=require('node:sqlite'))}catch{console.error('\nLeadFlow needs Node.js 22.5 or newer (built-in SQLite). Install the current LTS from https://nodejs.org\n');process.exit(1)}
const file=process.env.DB_FILE||path.join(__dirname,'..','data','leadflow.db');
fs.mkdirSync(path.dirname(file),{recursive:true});
const raw=new DatabaseSync(file);
raw.exec('PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000;');
let depth=0;
const db={exec:q=>raw.exec(q),prepare:q=>raw.prepare(q),
  transaction:fn=>(...a)=>{if(depth)return fn(...a);raw.exec('BEGIN');depth++;try{const r=fn(...a);raw.exec('COMMIT');return r}catch(e){raw.exec('ROLLBACK');throw e}finally{depth--}}};
db.exec(`
CREATE TABLE IF NOT EXISTS organizations(id INTEGER PRIMARY KEY,name TEXT NOT NULL,slug TEXT UNIQUE NOT NULL,api_key TEXT UNIQUE NOT NULL,webhook_secret TEXT NOT NULL,timezone TEXT DEFAULT 'America/Chicago',phone TEXT,address TEXT,business_hours TEXT DEFAULT 'Mon-Fri 8am-5pm',service_areas TEXT DEFAULT '',faqs TEXT DEFAULT '',ai_enabled INTEGER DEFAULT 1,status TEXT DEFAULT 'active',created_at TEXT);
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,org_id INTEGER REFERENCES organizations(id),email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,name TEXT,role TEXT NOT NULL,active INTEGER DEFAULT 1,reset_token TEXT,reset_expires INTEGER,created_at TEXT);
CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL REFERENCES organizations(id),name TEXT,phone TEXT,email TEXT,source TEXT DEFAULT 'manual',service TEXT,location TEXT,status TEXT DEFAULT 'new',assigned_to INTEGER,urgency TEXT DEFAULT 'normal',automation_paused INTEGER DEFAULT 0,opted_out INTEGER DEFAULT 0,sms_consent INTEGER DEFAULT 0,ai_state TEXT,first_response_at TEXT,created_at TEXT,updated_at TEXT);
CREATE INDEX IF NOT EXISTS idx_leads_org ON leads(org_id,status,created_at);
CREATE TABLE IF NOT EXISTS activities(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,lead_id INTEGER NOT NULL,type TEXT,data TEXT,created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_act_lead ON activities(org_id,lead_id);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,lead_id INTEGER NOT NULL,channel TEXT,direction TEXT,sender TEXT,body TEXT,subject TEXT,status TEXT,provider_id TEXT,error TEXT,idem_key TEXT,created_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_idem ON messages(org_id,idem_key) WHERE idem_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_msg_lead ON messages(org_id,lead_id,created_at);
CREATE TABLE IF NOT EXISTS templates(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,name TEXT,channel TEXT,subject TEXT,body TEXT);
CREATE TABLE IF NOT EXISTS workflows(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,name TEXT,trigger TEXT,active INTEGER DEFAULT 1,steps TEXT,stop_on TEXT);
CREATE TABLE IF NOT EXISTS workflow_executions(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,workflow_id INTEGER NOT NULL,lead_id INTEGER NOT NULL,status TEXT,current_step INTEGER DEFAULT 0,stop_reason TEXT,log TEXT DEFAULT '[]',created_at TEXT,updated_at TEXT);
CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY,org_id INTEGER,type TEXT,payload TEXT,run_at INTEGER,status TEXT DEFAULT 'pending',attempts INTEGER DEFAULT 0,idem_key TEXT UNIQUE,last_error TEXT,created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(status,run_at);
CREATE TABLE IF NOT EXISTS services(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,name TEXT,duration_min INTEGER DEFAULT 60,active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS availability(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,user_id INTEGER NOT NULL,weekday INTEGER,start TEXT,end TEXT);
CREATE TABLE IF NOT EXISTS appointments(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,lead_id INTEGER NOT NULL,service_id INTEGER,staff_id INTEGER,start_ts TEXT,end_ts TEXT,status TEXT DEFAULT 'scheduled',created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_appt ON appointments(org_id,staff_id,start_ts);
CREATE TABLE IF NOT EXISTS suppression(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,address TEXT,reason TEXT,created_at TEXT,UNIQUE(org_id,address));
CREATE TABLE IF NOT EXISTS consents(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,lead_id INTEGER NOT NULL,channel TEXT,granted INTEGER,source TEXT,created_at TEXT);
CREATE TABLE IF NOT EXISTS integrations(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,provider TEXT,config TEXT,updated_at TEXT,UNIQUE(org_id,provider));
CREATE TABLE IF NOT EXISTS subscriptions(org_id INTEGER PRIMARY KEY,plan TEXT,status TEXT,renews_at TEXT,stripe_customer_id TEXT,stripe_subscription_id TEXT,setup_paid INTEGER DEFAULT 0,cancel_at_period_end INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS stripe_events(id TEXT PRIMARY KEY,type TEXT,created_at TEXT);
CREATE TABLE IF NOT EXISTS audit_logs(id INTEGER PRIMARY KEY,org_id INTEGER,user_id INTEGER,action TEXT,detail TEXT,created_at TEXT);
CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,lead_id INTEGER,text TEXT,read INTEGER DEFAULT 0,created_at TEXT);
`);
// Lightweight migration for databases created before Stripe billing existed.
for(const [col,def] of [['stripe_customer_id','TEXT'],['stripe_subscription_id','TEXT'],['setup_paid','INTEGER DEFAULT 0'],['cancel_at_period_end','INTEGER DEFAULT 0']]){
  if(!raw.prepare('PRAGMA table_info(subscriptions)').all().some(c=>c.name===col))raw.exec(`ALTER TABLE subscriptions ADD COLUMN ${col} ${def}`);
}
module.exports=db;
