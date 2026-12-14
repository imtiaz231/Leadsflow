// Provider adapter layer: SMS (Twilio) and email (Resend). Falls back to a mock provider that logs messages.
const db=require('./db'),{dec}=require('./lib');
function cfg(orgId,p){const r=db.prepare('SELECT config FROM integrations WHERE org_id=? AND provider=?').get(orgId,p);try{return r?JSON.parse(dec(r.config)):{}}catch{return {}}}
function twilioCfg(o){const c=cfg(o.id,'twilio');return{sid:c.sid||process.env.TWILIO_ACCOUNT_SID,token:c.token||process.env.TWILIO_AUTH_TOKEN,from:c.from||process.env.TWILIO_FROM_NUMBER}}
function resendCfg(o){const c=cfg(o.id,'resend');return{key:c.key||process.env.RESEND_API_KEY,from:c.from||process.env.EMAIL_FROM}}
const twilioToken=o=>twilioCfg(o).token||null;
function status(o){const t=twilioCfg(o),r=resendCfg(o);return{sms:t.sid&&t.token&&t.from?'twilio':'mock',email:r.key&&r.from?'resend':'mock'}}
async function send(o,channel,{to,subject,body}){
  if(channel==='sms'){const t=twilioCfg(o);
    if(t.sid&&t.token&&t.from){const r=await fetch(`https://api.twilio.com/2010-04-01/Accounts/${t.sid}/Messages.json`,{method:'POST',headers:{Authorization:'Basic '+Buffer.from(t.sid+':'+t.token).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({To:to,From:t.from,Body:body,...(process.env.APP_URL?{StatusCallback:process.env.APP_URL.replace(/\/+$/,'')+'/api/webhooks/twilio-status/'+o.slug}:{})})});
      const d=await r.json();if(!r.ok)throw new Error(d.message||'Twilio error');return{id:d.sid,status:'sent'}}}
  else{const c=resendCfg(o);
    if(c.key&&c.from){const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+c.key,'Content-Type':'application/json'},body:JSON.stringify({from:c.from,to:[to],subject:subject||'Message from '+o.name,text:body})});
      const d=await r.json();if(!r.ok)throw new Error(d.message||'Resend error');return{id:d.id,status:'sent'}}}
  if(!process.env.QUIET)console.log(`[mock ${channel}] org=${o.id} to=${to}: ${body.slice(0,90).replace(/\n/g,' ')}`);
  return{id:'mock_'+Date.now()+Math.floor(Math.random()*1e4),status:'delivered'};
}
module.exports={send,status,cfg,twilioToken};
