// AI assistant: intent/detail extraction, FAQ answers only from business-approved info, optional LLM for summaries/drafts.
const SERVICES=[['roof replacement',/replac|new roof|re-?roof/],['storm damage',/storm|hail|wind|tree/],['leak repair',/leak|drip|water|ceiling stain/],['roof repair',/repair|fix|missing shingle|damage/],['roof inspection',/inspect|estimate|quote|look at/],['gutters',/gutter/]];
function analyze(text){
  const t=String(text||'').toLowerCase().trim();
  let intent='info';
  if(/^\s*(stop|stopall|unsubscribe|cancel|end|quit)\s*[.!]?$/.test(t))intent='stop';
  else if(/^\s*(start|unstop)\s*[.!]?$/.test(t))intent='start';
  else if(/human|real person|someone|call me|speak (to|with)|manager|talk to/.test(t))intent='human';
  else if(/^\s*[1-3]\s*[.)]?\s*$/.test(t))intent='slot';
  else if(/how much|price|cost|cheap|afford|\$|ballpark|rate/.test(t))intent='price';
  else if(/warrant|guarantee|licen[sc]|insur|bonded|permit/.test(t))intent='warranty';
  else if(/book|schedule|appointment|come out|available|availability|tomorrow|today|inspection|visit|when can/.test(t))intent='booking';
  else if(/hours|open|close/.test(t))intent='hours';
  else if(/service area|do you (serve|work|come)|located|where are you/.test(t))intent='area';
  else if(/^(hi|hello|hey)\b/.test(t))intent='greeting';
  const svc=SERVICES.find(([,re])=>re.test(t));
  return{intent,slot:intent==='slot'?parseInt(t,10):null,service:svc?svc[0]:null,zip:(t.match(/\b\d{5}\b/)||[])[0]||null,urgency:/emergency|urgent|asap|leak|flood|collapse|right away|pouring/.test(t)?'high':'normal'};
}
function faqAnswer(org,text){
  const words=new Set(String(text).toLowerCase().match(/[a-z]{4,}/g)||[]);let best=null,score=0;
  for(const line of String(org.faqs||'').split('\n')){const [q,...a]=line.split('|');if(!q||!a.length)continue;
    const s=(q.toLowerCase().match(/[a-z]{4,}/g)||[]).filter(w=>words.has(w)).length;if(s>score){score=s;best=a.join('|').trim()}}
  return score>=1?best:null;
}
async function llm(system,user){
  const key=process.env.ANTHROPIC_API_KEY;if(!key)return null;
  try{const r=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'x-api-key':key,'anthropic-version':'2023-06-01','content-type':'application/json'},body:JSON.stringify({model:process.env.AI_MODEL||'claude-sonnet-4-6',max_tokens:400,system,messages:[{role:'user',content:user}]})});
    const d=await r.json();return d.content&&d.content[0]&&d.content[0].text||null}catch{return null}
}
const GUARD='You assist a US roofing business. Use ONLY the BUSINESS INFO provided. Never invent prices, quotes, warranties, licensing claims, timelines, availability or technical advice. If unsure, say a team member will follow up. Keep replies under 60 words.';
const transcript=msgs=>msgs.map(m=>`${m.direction==='in'?'Customer':'Business'}: ${m.body}`).join('\n');
async function summary(org,lead,msgs){
  const out=await llm(GUARD,`Summarize this lead conversation in 2 sentences.\n${transcript(msgs)}`);if(out)return out;
  const last=[...msgs].reverse().find(m=>m.direction==='in');
  return`${lead.name||'Lead'} enquired${lead.service?' about '+lead.service:''}${lead.location?' ('+lead.location+')':''}; ${msgs.length} message(s) so far, urgency ${lead.urgency}.${last?' Last customer message: "'+last.body.slice(0,120)+'"':' No customer reply yet.'}`;
}
async function draft(org,lead,msgs){
  const info=`BUSINESS INFO\nName: ${org.name}\nHours: ${org.business_hours}\nService areas: ${org.service_areas}\nFAQs:\n${org.faqs}`;
  return await llm(GUARD,`${info}\n\nConversation:\n${transcript(msgs)}\n\nDraft the next reply from the business.`);
}
module.exports={analyze,faqAnswer,summary,draft,llm};
