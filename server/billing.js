// Stripe billing (no SDK needed): Checkout for subscriptions, Billing Portal, signed webhooks.
// Works with just STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET in .env. Prices are created inline by Checkout,
// so nothing has to be set up in the Stripe dashboard (optional STRIPE_PRICE_<PLAN> ids override this).
const crypto=require('crypto'),db=require('./db'),L=require('./lib');
const {now,audit,notify}=L;
const API=()=>process.env.STRIPE_API_BASE||'https://api.stripe.com';
const configured=()=>!!process.env.STRIPE_SECRET_KEY;
const appUrl=req=>(process.env.APP_URL||`${req.protocol}://${req.get('host')}`).replace(/\/+$/,'');

// Flatten nested objects into Stripe's form encoding: a[b][0][c]=d
function form(obj,prefix,out=[]){
  for(const [k,v] of Object.entries(obj)){if(v===undefined||v===null)continue;const key=prefix?`${prefix}[${k}]`:k;
    if(Array.isArray(v))v.forEach((x,i)=>typeof x==='object'?form(x,`${key}[${i}]`,out):out.push([`${key}[${i}]`,x]));
    else if(typeof v==='object')form(v,key,out);else out.push([key,v])}
  return out;
}
async function stripe(method,path,body){
  const r=await fetch(API()+path,{method,headers:{Authorization:'Bearer '+process.env.STRIPE_SECRET_KEY,'Content-Type':'application/x-www-form-urlencoded'},body:body?new URLSearchParams(form(body)).toString():undefined});
  const d=await r.json().catch(()=>({}));
  if(!r.ok)throw Object.assign(new Error((d.error&&d.error.message)||'Stripe error'),{status:502});
  return d;
}

function sessionBody(PLANS,org,sub,plan,user,base){
  const P=PLANS[plan],envPrice=process.env['STRIPE_PRICE_'+plan.toUpperCase()],envSetup=process.env['STRIPE_PRICE_'+plan.toUpperCase()+'_SETUP'];
  const items=[envPrice?{price:envPrice,quantity:1}:{quantity:1,price_data:{currency:'usd',unit_amount:P.price*100,recurring:{interval:'month'},product_data:{name:`LeadFlow ${P.name}`,description:`${P.leads} leads/mo · ${P.users} users`}}}];
  if(P.setup>0&&!(sub&&sub.setup_paid))items.push(envSetup?{price:envSetup,quantity:1}:{quantity:1,price_data:{currency:'usd',unit_amount:P.setup*100,product_data:{name:`LeadFlow ${P.name} setup fee (one-time)`}}});
  const meta={org_id:String(org),plan};
  const b={mode:'subscription',line_items:items,client_reference_id:String(org),metadata:meta,subscription_data:{metadata:meta},allow_promotion_codes:true,
    success_url:`${base}/#/settings/billing?paid=1`,cancel_url:`${base}/#/settings/billing?canceled=1`};
  if(sub&&sub.stripe_customer_id)b.customer=sub.stripe_customer_id;else b.customer_email=user.email;
  return b;
}
async function createCheckout(PLANS,req){
  const plan=req.body.plan;if(!PLANS[plan])throw Object.assign(new Error('Unknown plan'),{status:400});
  const sub=db.prepare('SELECT * FROM subscriptions WHERE org_id=?').get(req.org);
  if(sub&&sub.status==='active'&&sub.plan===plan&&sub.stripe_subscription_id)throw Object.assign(new Error('You are already on this plan'),{status:400});
  const s=await stripe('POST','/v1/checkout/sessions',sessionBody(PLANS,req.org,sub,plan,req.user,appUrl(req)));
  audit(req.org,req.user.id,'checkout_started',{plan});
  return{url:s.url};
}
async function createPortal(req){
  const sub=db.prepare('SELECT * FROM subscriptions WHERE org_id=?').get(req.org);
  if(!sub||!sub.stripe_customer_id)throw Object.assign(new Error('No billing account yet. Subscribe to a plan first.'),{status:400});
  const s=await stripe('POST','/v1/billing_portal/sessions',{customer:sub.stripe_customer_id,return_url:`${appUrl(req)}/#/settings/billing`});
  return{url:s.url};
}

// Stripe-Signature: t=timestamp,v1=hmac_sha256(secret, `${t}.${rawBody}`)
function verifySignature(raw,header,secret,tolerance=300){
  if(!header||!secret)return false;
  const parts=Object.fromEntries(String(header).split(',').map(x=>x.split('=')).filter(x=>x.length===2));
  const sigs=String(header).split(',').filter(x=>x.startsWith('v1=')).map(x=>x.slice(3));
  const t=parts.t;if(!t||!sigs.length||Math.abs(Date.now()/1000-Number(t))>tolerance)return false;
  const exp=crypto.createHmac('sha256',secret).update(`${t}.`).update(raw).digest('hex');
  return sigs.some(s=>s.length===exp.length&&crypto.timingSafeEqual(Buffer.from(s),Buffer.from(exp)));
}
const mapStatus=s=>({active:'active',trialing:'trialing',past_due:'past_due',unpaid:'past_due',canceled:'canceled',incomplete:'past_due',incomplete_expired:'canceled',paused:'past_due'}[s]||'past_due');
const orgByCustomer=c=>c&&db.prepare('SELECT org_id FROM subscriptions WHERE stripe_customer_id=?').get(c);

async function handleEvent(PLANS,ev){
  if(db.prepare('SELECT 1 FROM stripe_events WHERE id=?').get(ev.id))return{duplicate:true};
  const o=ev.data&&ev.data.object||{};
  if(ev.type==='checkout.session.completed'&&o.mode==='subscription'){
    const org=+(o.client_reference_id||(o.metadata&&o.metadata.org_id));const plan=o.metadata&&o.metadata.plan;
    if(org&&PLANS[plan]&&db.prepare('SELECT 1 FROM organizations WHERE id=?').get(org)){
      const old=db.prepare('SELECT stripe_subscription_id FROM subscriptions WHERE org_id=?').get(org);
      if(o.payment_status&&!['paid','no_payment_required'].includes(o.payment_status))throw new Error('Checkout not paid yet');
      db.prepare("UPDATE subscriptions SET plan=?,status='active',stripe_customer_id=?,stripe_subscription_id=?,setup_paid=CASE WHEN ?>0 THEN 1 ELSE setup_paid END,cancel_at_period_end=0 WHERE org_id=?").run(plan,o.customer,o.subscription,PLANS[plan].setup,org);
      audit(org,null,'subscription_started',{plan,subscription:o.subscription});notify(org,`Payment received - ${PLANS[plan].name} plan is active`);
      // Plan switch: cancel the previous Stripe subscription so the customer is not billed twice.
      if(old&&old.stripe_subscription_id&&old.stripe_subscription_id!==o.subscription&&configured())await stripe('DELETE','/v1/subscriptions/'+old.stripe_subscription_id).catch(e=>audit(org,null,'old_subscription_cancel_failed',{error:e.message}));
    }
  }else if(ev.type==='customer.subscription.updated'||ev.type==='customer.subscription.deleted'){
    const row=db.prepare('SELECT * FROM subscriptions WHERE stripe_subscription_id=?').get(o.id);
    if(row){ // events for a replaced (old) subscription are ignored because the id no longer matches
      const st=ev.type==='customer.subscription.deleted'?'canceled':mapStatus(o.status),end=o.current_period_end?new Date(o.current_period_end*1000).toISOString():row.renews_at;
      db.prepare('UPDATE subscriptions SET status=?,renews_at=?,cancel_at_period_end=? WHERE org_id=?').run(st,end,o.cancel_at_period_end?1:0,row.org_id);
      audit(row.org_id,null,'subscription_'+st,{});if(st==='canceled')notify(row.org_id,'Subscription canceled. Subscribe again to keep using LeadFlow.');
    }
  }else if(ev.type==='invoice.payment_failed'){
    const r=orgByCustomer(o.customer);if(r){db.prepare("UPDATE subscriptions SET status='past_due' WHERE org_id=? AND stripe_subscription_id=?").run(r.org_id,o.subscription);notify(r.org_id,'Payment failed. Please update your card under Settings → Billing.');audit(r.org_id,null,'payment_failed',{invoice:o.id})}
  }else if(ev.type==='invoice.paid'){
    const r=orgByCustomer(o.customer);if(r){db.prepare("UPDATE subscriptions SET status='active' WHERE org_id=? AND stripe_subscription_id=? AND status IN ('past_due','trialing')").run(r.org_id,o.subscription);audit(r.org_id,null,'invoice_paid',{invoice:o.id,amount:o.amount_paid})}
  }
  db.prepare('INSERT OR IGNORE INTO stripe_events(id,type,created_at) VALUES(?,?,?)').run(ev.id,ev.type,now());
  return{ok:true};
}
module.exports={configured,createCheckout,createPortal,verifySignature,handleEvent,stripe};
