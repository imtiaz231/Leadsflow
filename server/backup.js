// Online backup of the SQLite DB:  npm run backup  -> data/backups/leadflow-<timestamp>.db (keeps newest 14)
require('./env');const path=require('path'),fs=require('fs'),db=require('./db');
const dir=process.env.BACKUP_DIR||path.join(__dirname,'..','data','backups');fs.mkdirSync(dir,{recursive:true});
const out=path.join(dir,`leadflow-${new Date().toISOString().replace(/[:.]/g,'-')}.db`);
db.exec(`VACUUM INTO '${out.replace(/'/g,"''")}'`);console.log('Backup written:',out);
for(const f of fs.readdirSync(dir).filter(x=>x.endsWith('.db')).sort().slice(0,-14))fs.unlinkSync(path.join(dir,f));
