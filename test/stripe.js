// Stripe + hardening tests. Uses a fake local Stripe API, so no real keys or network needed.
process.env.DB_FILE=require('path').join(require('os').tmpdir(),'lf_stripe_'+Date.now()+'.db');process.env.QUIET='1';process.env.DEMO_SPEED='1000000';
const crypto=require('crypto'),assert=require('assert'),http=require('http'),{spawnSync}=require('child_process');
const app=require('../server/index'),E=require('../server/engine'),db=require('../server/db');
const srv=app.listen(0),base=`http://localhost:${srv.address().port}`;
const seen=[];const fake=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c).on('end',()=>{seen.push({m:req.method,u:req.url,b:new URLSearchParams(b),auth:req.headers.authorization});res.setHeader('content-type','application/json');
  if(req.url==='/v1/checkout/sessions')return res.end(JSON.stringify({id:'cs_1',url:'https://checkout.stripe.test/c/cs_1'}));
  if(req.url==='/v1/billing_portal/sessions')return res.end(JSON.stringify({url:'https://billing.stripe.test/p/1'}));
  res.end(JSON.stringify({id:'x',status:'canceled'}))})}).listen(0);
const call=async(m,p,b,t,h={},raw)=>{const r=await fetch(base+p,{method:m,headers:{...(raw?{}:{'Content-Type':'application/json'}),...(t?{Authorization:'Bearer '+t}:{}),...h},body:b==null?undefined:raw?b:typeof b==='string'?b:JSON.stringify(b)});return{s:r.status,d:await r.json().catch(()=>({}))}};
const SECRET='whsec_test_123';
const hook=(ev,{secret=SECRET,age=0}={})=>{const raw=JSON.stringify(ev),t=Math.floor(Date.now()/1000)-age,sig=crypto.createHmac('sha256',secret).update(`${t}.${raw}`).digest('hex');return call('POST','/api/webhooks/stripe',raw,null,{'Stripe-Signature':`t=${t},v1=${sig}`,'Content-Type':'application/json'},true)};
let n=0;const ok=(c,m)=>{assert(c,m);console.log('  ✓',m);n++};
let evn=0;const ev=(type,object)=>({id:'evt_'+(++evn),type,data:{object}});
(async()=>{
  const A=(await call('POST','/api/auth/register',{business:'Alpha Roofing',email:'a@a.com',password:'password1'})).d,B=(await call('POST','/api/auth/register',{business:'Beta Roofing',email:'b@b.com',password:'password1'})).d;
  const orgA=(await call('GET','/api/me',null,A.token)).d.org.id,orgB=(await call('GET','/api/me',null,B.token)).d.org.id;
  const sub=id=>db.prepare('SELECT * FROM subscriptions WHERE org_id=?').get(id);
  // --- no Stripe keys: demo mode
  ok((await call('POST','/api/billing/checkout',{plan:'starter'},A.token)).s===503,'checkout refused politely when Stripe keys are missing');
  ok((await call('GET','/api/billing/config',null,A.token)).d.demo_switching===true,'demo plan switching available only without Stripe');
  ok((await call('POST','/api/webhooks/stripe','{}',null,{},true)).s===503,'webhook refuses when STRIPE_WEBHOOK_SECRET is missing');
  // --- configure Stripe (fake API)
  process.env.STRIPE_SECRET_KEY='sk_test_fake';process.env.STRIPE_WEBHOOK_SECRET=SECRET;process.env.STRIPE_API_BASE=`http://localhost:${fake.address().port}`;process.env.APP_URL='https://app.example.com';
  ok((await call('POST','/api/billing/plan',{plan:'growth'},A.token)).s===400&&sub(orgA).plan==='founding','free plan switching is blocked once Stripe is configured');
  // roles
  const ag=await call('POST','/api/team',{email:'ag@a.com',password:'password1',role:'agent',name:'Agent'},A.token);const AG=(await call('POST','/api/auth/login',{email:'ag@a.com',password:'password1'})).d.token;
  ok((await call('POST','/api/billing/checkout',{plan:'starter'},AG)).s===403,'only the owner can start checkout');
  ok((await call('POST','/api/billing/checkout',{plan:'nope'},A.token)).s===400,'unknown plan rejected');
  // checkout for founding: recurring $250 + one-time $200 setup
  let r=await call('POST','/api/billing/checkout',{plan:'founding'},A.token);const cs=seen.find(x=>x.u==='/v1/checkout/sessions');
  ok(r.s===200&&r.d.url.startsWith('https://checkout.stripe.test/'),'checkout session URL returned');
  ok(cs.auth==='Bearer sk_test_fake'&&cs.b.get('mode')==='subscription'&&cs.b.get('client_reference_id')===String(orgA)&&cs.b.get('metadata[plan]')==='founding','session carries org id + plan, subscription mode');
  ok(cs.b.get('line_items[0][price_data][unit_amount]')==='25000'&&cs.b.get('line_items[0][price_data][recurring][interval]')==='month','recurring price is $250/month');
  ok(cs.b.get('line_items[1][price_data][unit_amount]')==='20000'&&!cs.b.get('line_items[1][price_data][recurring][interval]'),'one-time $200 setup fee added');
  ok(cs.b.get('success_url').startsWith('https://app.example.com/#/settings/billing'),'redirects back to the app after payment');
  // --- webhooks
  ok((await call('POST','/api/webhooks/stripe','{"id":"evt_x"}',null,{'Stripe-Signature':'t=1,v1=bad'},true)).s===400,'webhook rejects bad signature');
  ok((await hook(ev('checkout.session.completed',{mode:'subscription'}),{secret:'wrong'})).s===400,'webhook rejects wrong secret');
  ok((await hook(ev('checkout.session.completed',{mode:'subscription'}),{age:3600})).s===400,'webhook rejects replayed (old) signature');
  const done=ev('checkout.session.completed',{mode:'subscription',client_reference_id:String(orgA),metadata:{org_id:String(orgA),plan:'founding'},customer:'cus_A',subscription:'sub_A1',payment_status:'paid'});
  ok((await hook(done)).s===200,'valid checkout.session.completed accepted');
  let s=sub(orgA);ok(s.status==='active'&&s.plan==='founding'&&s.stripe_customer_id==='cus_A'&&s.stripe_subscription_id==='sub_A1'&&s.setup_paid===1,'org activated + Stripe ids saved + setup marked paid');
  ok((await hook(done)).d.duplicate===true,'duplicate event ignored (idempotent)');
  ok(sub(orgB).status==='trialing'&&sub(orgB).stripe_customer_id==null,'other tenant untouched');
  const bill=(await call('GET','/api/billing',null,A.token)).d;ok(bill.subscription.has_billing_account&&!('stripe_customer_id' in bill.subscription),'billing API does not leak Stripe ids');
  // portal
  ok((await call('POST','/api/billing/portal',null,A.token)).d.url.startsWith('https://billing.stripe.test'),'billing portal link works for subscribed org');
  ok((await call('POST','/api/billing/portal',null,B.token)).s===400,'portal refused for org with no billing account');
  // second checkout must not charge setup again; and switching cancels the old subscription
  seen.length=0;await call('POST','/api/billing/checkout',{plan:'growth'},A.token);const cs2=seen.find(x=>x.u==='/v1/checkout/sessions');
  ok(cs2.b.get('customer')==='cus_A'&&!cs2.b.get('customer_email'),'existing Stripe customer reused');
  await hook(ev('checkout.session.completed',{mode:'subscription',client_reference_id:String(orgA),metadata:{org_id:String(orgA),plan:'growth'},customer:'cus_A',subscription:'sub_A2',payment_status:'paid'}));
  s=sub(orgA);ok(s.plan==='growth'&&s.stripe_subscription_id==='sub_A2','plan switched to growth');
  ok(seen.some(x=>x.m==='DELETE'&&x.u==='/v1/subscriptions/sub_A1'),'old Stripe subscription canceled (no double billing)');
  await hook(ev('customer.subscription.deleted',{id:'sub_A1',status:'canceled'}));ok(sub(orgA).status==='active','late "deleted" event for the OLD subscription is ignored');
  // lifecycle
  await hook(ev('invoice.payment_failed',{id:'in_1',customer:'cus_A',subscription:'sub_A2'}));ok(sub(orgA).status==='past_due','failed payment → past_due');
  ok((await call('POST','/api/leads',{name:'Grace',phone:'5125550000',consent:true},A.token)).s===200,'past_due keeps a grace period (leads still accepted)');
  await hook(ev('invoice.paid',{id:'in_2',customer:'cus_A',subscription:'sub_A2',amount_paid:39900}));ok(sub(orgA).status==='active','paid invoice → active again');
  const end=Math.floor(Date.now()/1000)+86400*30;await hook(ev('customer.subscription.updated',{id:'sub_A2',status:'active',current_period_end:end,cancel_at_period_end:true}));
  ok(sub(orgA).cancel_at_period_end===1&&Math.abs(Date.parse(sub(orgA).renews_at)/1000-end)<2,'renewal date + cancel-at-period-end synced');
  await hook(ev('customer.subscription.deleted',{id:'sub_A2',status:'canceled'}));ok(sub(orgA).status==='canceled','subscription canceled → canceled');
  r=await call('POST','/api/leads',{name:'Blocked',phone:'5125550001',consent:true},A.token);ok(r.s===402,'canceled org cannot create leads (402)');
  ok((await E.sendMessage({orgId:orgA,leadId:db.prepare('SELECT id FROM leads WHERE org_id=? LIMIT 1').get(orgA).id,channel:'sms',body:'hi'})).reason==='subscription inactive','canceled org cannot send messages');
  // trial expiry
  db.prepare("UPDATE subscriptions SET renews_at=? WHERE org_id=?").run(new Date(Date.now()-864e5).toISOString(),orgB);
  ok((await call('POST','/api/leads',{name:'Late',phone:'5125550002'},B.token)).s===402,'expired trial blocks new leads until payment');
  ok((await call('GET','/api/billing',null,B.token)).d.subscription.active===false,'billing API reports inactive subscription');
  // --- regressions for fixed bugs
  const C=(await call('POST','/api/auth/register',{business:'Gamma Roofing',email:'c@c.com',password:'password1'})).d;
  const lc=(await call('POST','/api/leads',{name:'Status Test',phone:'5125553333',consent:true},C.token)).d.lead;
  await call('PATCH','/api/leads/'+lc.id,{status:'qualified'},C.token);
  ok((await call('GET','/api/leads/'+lc.id,null,C.token)).d.executions.some(e=>e.status==='running'),'changing status to "qualified" no longer cancels the follow-up sequence');
  await call('PATCH','/api/leads/'+lc.id,{status:'won'},C.token);
  ok(!(await call('GET','/api/leads/'+lc.id,null,C.token)).d.executions.some(e=>e.status==='running'&&e.name.startsWith('New lead')),'terminal status (won) does stop follow-ups');
  const ub=db.prepare('SELECT id FROM users WHERE org_id=?').get(orgB).id;
  const lx=(await call('POST','/api/leads',{name:'Cross',phone:'5125554444',assigned_to:db.prepare('SELECT id FROM users WHERE org_id=?').get(orgA).id},C.token)).d.lead;
  ok(lx.assigned_to!==db.prepare('SELECT id FROM users WHERE org_id=?').get(orgA).id,'lead cannot be assigned to another tenant\'s user');
  const callR=await call('POST',`/api/leads/${lx.id}/calls`,{outcome:'no_answer',notes:'left VM'},C.token);ok(callR.s===200&&(await call('GET','/api/leads/'+lx.id,null,C.token)).d.activities.some(a=>a.type==='call'),'call outcomes are logged on the timeline');
  const fg=await call('POST','/api/auth/forgot',{email:'c@c.com'});ok(fg.d.dev_reset_link.startsWith('https://app.example.com/#/reset'),'reset link built from APP_URL (no Host-header poisoning)');
  // --- Twilio inbound webhook + unsubscribe link
  const slugC=(await call('GET','/api/org',null,C.token)).d.slug;await call('PUT','/api/integrations/twilio',{sid:'ACtest',token:'tw_token',from:'+15125550100'},C.token);
  const tw=(params,url)=>{const data=Object.keys(params).sort().reduce((a,k)=>a+k+params[k],'');return crypto.createHmac('sha1','tw_token').update(url+data).digest('base64')};
  const params={From:'+15125553333',Body:'Hi I have a leak',MessageSid:'SM1'},url=`https://app.example.com/api/webhooks/twilio/${slugC}`;
  ok((await call('POST','/api/webhooks/twilio/'+slugC,new URLSearchParams(params).toString(),null,{'Content-Type':'application/x-www-form-urlencoded','X-Twilio-Signature':'bad'},true)).s===403,'Twilio webhook rejects bad signature');
  const tr=await fetch(base+'/api/webhooks/twilio/'+slugC,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','X-Twilio-Signature':tw(params,url)},body:new URLSearchParams(params).toString()});
  ok(tr.status===200&&(await tr.text()).includes('<Response>'),'Twilio inbound SMS accepted (signed)');
  ok((await call('GET','/api/leads/'+lc.id,null,C.token)).d.messages.some(m=>m.direction==='in'&&/leak/.test(m.body)),'inbound SMS lands in the lead conversation');
  const sig=require('../server/lib').unsubSig(orgA,1);const page=await fetch(`${base}/unsubscribe/${orgA}/1/${sig}`);ok(page.status===200&&(await page.text()).includes('unsubscribe'),'unsubscribe page renders');
  const l1=db.prepare('SELECT id FROM leads WHERE org_id=? LIMIT 1').get(orgA).id,sg=require('../server/lib').unsubSig(orgA,l1);
  await fetch(`${base}/unsubscribe/${orgA}/${l1}/${sg}`,{method:'POST'});ok(E.getLead(orgA,l1).opted_out===1,'email unsubscribe link opts the lead out');
  ok((await (await fetch(`${base}/unsubscribe/${orgA}/${l1}/deadbeef`,{method:'POST'})).text()).includes('not valid'),'forged unsubscribe link rejected');
  ok((await fetch(base+'/healthz')).status===200,'/healthz health check');
  // --- production safety
  const bad=spawnSync(process.execPath,['--no-warnings','server/index.js'],{cwd:require('path').join(__dirname,'..'),env:{...process.env,NODE_ENV:'production',APP_SECRET:'',JWT_SECRET:'',SUPERADMIN_PASSWORD:'admin12345',PORT:'0'},encoding:'utf8'});
  ok(bad.status===1&&/Refusing to start/.test(bad.stderr),'production refuses to start with default/weak secrets');
  console.log(`\nAll ${n} Stripe/hardening checks passed.`);srv.close();fake.close();process.exit(0);
})().catch(e=>{console.error('\nFAILED:',e.message,'\n',e.stack.split('\n').slice(1,4).join('\n'));process.exit(1)});
