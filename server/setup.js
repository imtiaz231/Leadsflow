// Creates .env with fresh random secrets on first run (cross-platform).
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const f=path.join(__dirname,'..','.env'),ex=path.join(__dirname,'..','.env.example');
if(!fs.existsSync(f)){let t=fs.readFileSync(ex,'utf8');const r=()=>crypto.randomBytes(24).toString('hex');
  t=t.replace(/^APP_SECRET=.*/m,'APP_SECRET='+r()).replace(/^JWT_SECRET=.*/m,'JWT_SECRET='+r());fs.writeFileSync(f,t);console.log('Created .env with fresh secrets.')}
