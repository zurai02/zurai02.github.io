/**
 * DomainGuard - Cloudflare Worker that monitors a domain and reports to Discord via a bot.
 *
 * Required:
 *   DISCORD_BOT_TOKEN   (secret)  bot token
 *   DISCORD_CHANNEL_ID            channel for alerts and reports
 *   STATE                         KV namespace binding
 *
 * Optional:
 *   DISCORD_PUBLIC_KEY            app public key, verifies /ping and /report slash commands
 *   ALERT_MENTION                 Discord user ID pinged on critical alerts
 *   GITHUB_TOKEN (secret), GITHUB_REPO ("owner/repo")   GitHub Pages checks
 *   PAID="true"                   larger subrequest budget (Workers Paid plan)
 *   SUBREQUEST_BUDGET, DNS_BUDGET override the computed budgets
 *   EXTRA_NAMES                   comma-separated extra subdomains to probe
 *   IGNORE_CHANGES                comma-separated "label|TYPE" to skip drift alerts
 *   FAILURES_BEFORE_ALERT (2), REMINDER_INTERVAL_HOURS (24), REPORT_EVERY_DAYS (7)
 *   FAST_SITE_CHECK="true"        5-minute site check (needs the "*\/5 * * * *" cron)
 *   CONTENT_WATCH="true"          alert on homepage content changes
 *   AUDIT="off"                   disable the daily site audit
 *   AUTO_FIX="false"              disable GitHub Pages auto-fix
 *   HEARTBEAT_PING_URL            URL pinged after each full run
 *   SITE_EXPECT                   text that must appear on the homepage
 *   SETUP_TOKEN (secret)          if set, /setup needs "Authorization: Bearer <token>"
 *   SCAN_TOKEN (secret)           required: /ping and /report only run when given this token (and STATE KV is bound)
 */

// -- Identity ------------------------------------------------------------------
const DOMAIN      = "zurai02.is-a.dev";
const SITE_URL    = `https://${DOMAIN}/`;
const MAIL_DOMAIN = `mail.${DOMAIN}`;

// -- Discord Bot ---------------------------------------------------------------
const DISCORD_API         = "https://discord.com/api/v10";
const DISCORD_TIMEOUT_MS  = 8_000;
const DISCORD_MAX_RETRIES = 3;
const DISCORD_RETRY_MS    = 1_000;
const DISCORD_MAX_RETRY_MS= 5_000;
const EMBEDS_PER_MESSAGE  = 10;
const MESSAGE_CHAR_LIMIT  = 6_000;
const FIELD_LIMIT         = 1_000;

// -- DNS -----------------------------------------------------------------------
const DNS_PRIMARY  = "https://cloudflare-dns.com/dns-query";
const DNS_FALLBACK = "https://dns.google/resolve";
const DNS_TYPES    = { A:1, NS:2, CNAME:5, MX:15, TXT:16, AAAA:28, TLSA:52, CAA:257 };
const TYPE_NAMES   = Object.fromEntries(Object.entries(DNS_TYPES).map(([n,v])=>[v,n]));
const CHECK_RESERVE       = 6;
const MAX_NAMES           = 40;
const RESERVED_SUBREQUESTS= 14;

// -- Checks --------------------------------------------------------------------
const CHECK_TIMEOUT_MS        = 10_000;
const SYNTH_TIMEOUT_MS        = 8_000;
const SYNTH_SLOW_MS           = 2_000;
const SYNTH_BODY_BYTES        = 64_000;
const SYNTH_UA                = "DomainGuard-Synthetic/2.0";
const SECURITY_UA             = "DomainGuard-SecurityScan/2.0";
const PING_TIMEOUT_MS         = 5_000;
const SITE_EXPECT_MAX_BYTES   = 64_000;
const SITE_RETRY_DELAY_MS     = 2_000;
const CONTENT_SAMPLE_BYTES    = 48_000;
const CONTENT_HASH_KEY        = "page-hash";
const AUDIT_INTERVAL_MS       = 24 * 60 * 60 * 1_000;
const AUDIT_MIN_CALLS         = 6;
const AUDIT_MAX_LINKS         = 10;
const AUDIT_PAGE_BYTES        = 128_000;
const PERF_KEEP_HOURS         = 168;
const MAX_BODY_BYTES          = 8_000;
const CT_TIMEOUT_MS           = 15_000;
const CT_REFRESH_MS           = 12 * 60 * 60 * 1_000;
const CT_URGENT_REFRESH_MS    = 60 * 60 * 1_000;
const CT_MAX_NAMES            = 20;
const CERT_MIN_DAYS           = 7;
const CERT_WATCH_DAYS         = 14;
const CERT_WARN_DAYS          = 21;
const SPF_MAX_LOOKUPS         = 10;
const SPF_MAX_DEPTH           = 6;
const SPF_REQUIRE_PROVIDER    = false;
const LATENCY_WARN_FACTOR     = 2.5;
const LATENCY_MIN_BASELINE    = 14;
const HEARTBEAT_INTERVAL_MS   = 7 * 24 * 60 * 60 * 1_000;
const DAY_MS                  = 24 * 60 * 60 * 1_000;
const STATE_KEY               = "monitor-state";
const FAST_STATE_KEY          = "site-fast-state";
const INCIDENTS_KEY           = "site-incidents";
const INCIDENTS_KEEP          = 30;
const MAINTENANCE_KEY         = "maintenance";
const GH_API                  = "https://api.github.com";
const GITHUB_PAGES_ADDRESS    = /^(?:185\.199\.10[89]\.|185\.199\.11[01]\.|2606:50c0:800[0-3]:)/;
const GH_REBUILD_COOLDOWN_MS  = 6 * 60 * 60 * 1_000;
const DEFAULT_FAILURES_BEFORE_ALERT = 2;
const DEFAULT_REMINDER_INTERVAL_MS  = 24 * 60 * 60 * 1_000;
const FAST_FAILURES_BEFORE_ALERT    = DEFAULT_FAILURES_BEFORE_ALERT;
const FAST_CRON                     = "*/5 * * * *";
const MAX_REPORTS_PER_HOUR          = 29;
const MAX_SCANS_PER_HOUR            = 6;
const MAX_SETUP_PER_HOUR            = 5;
const INTERACTION_MAX_BYTES         = 64_000;
const INTERACTION_MAX_SKEW_S        = 300;
const REPORT_LOCK_KEY               = "report-lock";
const REPORT_LOCK_TTL_S             = 120;
const MAX_TOKEN_FAILS_PER_HOUR      = 5;

const DKIM_SELECTORS = [
  "brevo1","brevo2","brevo","default","mail","dkim","google",
  "selector1","selector2","protonmail","k1","k2","k3","pm",
  "s1","s2","em","sm",
];
const DKIM_MAX_PROBES = 10;

const COMMON_LABELS      = ["www","mail","_mta-sts"];
const MAIL_COMMON_LABELS = ["_dmarc","_spf","brevo1._domainkey","brevo2._domainkey"];

const MAIL_PROVIDERS = [
  { match:"improvmx.com",                name:"ImprovMX",         spf:"spf.improvmx.com" },
  { match:"google.com",                  name:"Google Workspace",  spf:"_spf.google.com" },
  { match:"googlemail.com",              name:"Google Workspace",  spf:"_spf.google.com" },
  { match:"protonmail.ch",               name:"Proton Mail",       spf:"_spf.protonmail.ch" },
  { match:"mail.protection.outlook.com", name:"Microsoft 365",     spf:"spf.protection.outlook.com" },
  { match:"messagingengine.com",         name:"Fastmail",          spf:"spf.messagingengine.com" },
  { match:"brevo.com",                   name:"Brevo",             spf:"spf.sendinblue.com" },
  { match:"smtp-relay.brevo.com",        name:"Brevo SMTP",        spf:"spf.sendinblue.com" },
  { match:"sendinblue.com",             name:"Brevo (legacy)",    spf:"spf.sendinblue.com" },
];

const TAKEOVER_FINGERPRINTS = [
  { match:/\.github\.io$/,                             service:"GitHub Pages" },
  { match:/\.herokudns\.com$|\.herokussl\.com$/,       service:"Heroku" },
  { match:/\.netlify\.app$|\.netlify\.com$/,           service:"Netlify" },
  { match:/\.vercel\.app$|\.vercel\.com$|\.now\.sh$/,  service:"Vercel" },
  { match:/\.pages\.dev$/,                             service:"Cloudflare Pages" },
  { match:/\.azurewebsites\.net$|\.trafficmanager\.net$/, service:"Azure" },
  { match:/\.s3\.amazonaws\.com$|\.s3-website[.-]/,    service:"AWS S3" },
  { match:/\.firebaseapp\.com$|\.web\.app$/,            service:"Firebase" },
  { match:/\.ghost\.io$/,                               service:"Ghost" },
  { match:/\.surge\.sh$/,                               service:"Surge" },
  { match:/\.fastly\.net$/,                             service:"Fastly" },
  { match:/\.zendesk\.com$/,                            service:"Zendesk" },
  { match:/\.unbouncepages\.com$/,                      service:"Unbounce" },
  { match:/\.readme\.io$|\.readmeapi\.io$/,             service:"ReadMe" },
  { match:/\.pantheonsite\.io$/,                        service:"Pantheon" },
  { match:/\.webflow\.io$/,                             service:"Webflow" },
  { match:/\.myshopify\.com$/,                          service:"Shopify" },
  { match:/\.squarespace\.com$/,                        service:"Squarespace" },
  { match:/\.wpengine\.com$/,                           service:"WP Engine" },
];

const RISKY_TYPES = new Set(["A","AAAA","CNAME","NS","MX","CAA"]);

const SEVERITY_COOLDOWN = {
  critical: 0,
  warning:  4  * 60 * 60 * 1_000,
  advisory: 12 * 60 * 60 * 1_000,
};

const COLORS = {
  iodef:       0xe67e22,
  down:        0xe74c3c,
  warning:     0xf39c12,
  reminder:    0xe67e22,
  recovered:   0x2ecc71,
  heartbeat:   0x3498db,
  change:      0xf1c40f,
  critical:    0xe74c3c,
  advisory:    0x9b59b6,
};

// Security header checks removed (site is on GitHub Pages, which cannot set headers).

const SECURITY_PENALTIES = {
  exposedFile:     40,
  leakedSecret:    40,
  mixedContent:    15,
  noHttpsRedirect: 15,
  weakCsp:         15,
  missingCsp:      10,
  missingSri:       5,
  insecureCookie:   5,
  unsafeLinks:      5,
};

// -- Utilities -----------------------------------------------------------------
const sleep        = (ms) => new Promise(r=>setTimeout(r,ms));
const clip         = (text,max=FIELD_LIMIT) => text.length>max?`${text.slice(0,max-16)}\n... (truncated)`:text;
const relativeTime = (ms) => `<t:${Math.floor(ms/1_000)}:R>`;
const host         = (v) => String(v).trim().toLowerCase().replace(/\.$/,"");
const sameList     = (a,b) => a.length===b.length&&a.every((v,i)=>v===b[i]);
const inDomain     = (n) => n===DOMAIN||n.endsWith(`.${DOMAIN}`);
const shortName    = (n) => n===DOMAIN?"@":n.endsWith(`.${DOMAIN}`)?n.slice(0,-(DOMAIN.length+1)):n;
const pct          = (v) => v==null?"n/a":v>=99.995?"100%":`${v.toFixed(v>=99?2:1)}%`;
const isSpf        = (t) => /^v=spf1(\s|$)/i.test(t);
const isDkim       = (t) => !/^v=dmarc1(\s*;|$)/i.test(t)&&(/^v=dkim1(\s*;|$)/i.test(t)||/(?:^|;\s*)(?:k=(?:rsa|ed25519)|p=)/i.test(t));
const sameState    = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const toName       = (label) => { const c=host(label); if(c===""||c==="@") return DOMAIN; return inDomain(c)?c:`${c}.${DOMAIN}`; };

const hexBytes = (hex) => new Uint8Array((String(hex).match(/../g)??[]).map(h=>parseInt(h,16)));
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
// eslint-disable-next-line no-control-regex
const stripControl = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,"");
const defuseMentions = (s) => String(s).replace(/@(everyone|here)/gi,"@\u200b$1");

function timingSafeEqual(a,b) {
  const x=new TextEncoder().encode(String(a)), y=new TextEncoder().encode(String(b));
  let diff=x.length^y.length;
  for(let i=0;i<Math.max(x.length,y.length);i++) diff|=(x[i]??0)^(y[i]??0);
  return diff===0;
}

async function readBodyCapped(request,maxBytes) {
  if(Number(request.headers.get("content-length")??0)>maxBytes) return{overflow:true,body:""};
  const reader=request.body?.getReader();
  if(!reader) return{overflow:false,body:""};
  const dec=new TextDecoder(); let total=0,body="";
  for(;;) {
    const{done,value}=await reader.read(); if(done) break;
    total+=value.byteLength;
    if(total>maxBytes){ await reader.cancel().catch(()=>{}); return{overflow:true,body:""}; }
    body+=dec.decode(value,{stream:true});
  }
  return{overflow:false,body:body+dec.decode()};
}

async function verifyDiscord(publicKey,signature,timestamp,body,nowMs=Date.now()) {
  if(!/^[0-9a-f]{64}$/i.test(String(publicKey??""))) return false;
  if(!/^[0-9a-f]{128}$/i.test(String(signature??""))) return false;
  if(!/^\d{1,12}$/.test(String(timestamp??""))) return false;
  if(Math.abs(nowMs/1_000-Number(timestamp))>INTERACTION_MAX_SKEW_S) return false;
  try {
    const key=await crypto.subtle.importKey("raw",hexBytes(publicKey),{name:"Ed25519"},false,["verify"]);
    return await crypto.subtle.verify("Ed25519",key,hexBytes(signature),new TextEncoder().encode(timestamp+body));
  } catch { return false; }
}

async function hashContent(text) {
  const buf=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text));
  const bytes=new Uint8Array(buf,0,8); let hex="";
  for(let i=0;i<8;i++) hex+=bytes[i].toString(16).padStart(2,"0");
  return hex;
}

async function safeFetch(url,init,timeoutMs=CHECK_TIMEOUT_MS) {
  const ctrl=new AbortController();
  const id=setTimeout(()=>ctrl.abort(),timeoutMs);
  try { const response=await fetch(url,{...init,signal:ctrl.signal}); return {response}; }
  catch(error) { return {error}; }
  finally { clearTimeout(id); }
}
async function fetchWithTimeout(url,init,timeoutMs=CHECK_TIMEOUT_MS) {
  const {response,error}=await safeFetch(url,init,timeoutMs);
  if(error) throw error;
  return response;
}

async function readPrefix(response,maxBytes) {
  const reader=response.body?.getReader();
  if(!reader) return "";
  const decoder=new TextDecoder(), deadline=Date.now()+CHECK_TIMEOUT_MS;
  let total=0,text="";
  while(total<maxBytes) {
    const wait=deadline-Date.now(); if(wait<=0) break;
    let timer;
    const timeout=new Promise(r=>{ timer=setTimeout(()=>r({done:true}),wait); });
    const chunk=await Promise.race([reader.read(),timeout]);
    clearTimeout(timer);
    if(chunk.done) break;
    total+=chunk.value.byteLength;
    text+=decoder.decode(chunk.value,{stream:true});
  }
  await reader.cancel().catch(()=>{});
  return text+decoder.decode();
}

// -- Discord Bot ---------------------------------------------------------------
function embed({title,color,fields}) {
  return {
    title:  clip(title,250),
    color,
    fields: fields.map(({name,value,inline=false})=>({
      name:   clip(String(name),250),
      value:  clip(String(value)||"-"),
      inline,
    })),
    footer:    {text:"DomainGuard"},
    timestamp: new Date().toISOString(),
  };
}

function embeds({title,color,fields}) {
  const out=[];
  for(let i=0;i<fields.length||i===0;i+=25)
    out.push(embed({title:i===0?title:`${title} (cont.)`,color,fields:fields.slice(i,i+25)}));
  return out;
}

function chunkEmbeds(embeds) {
  const chunks=[]; let current=[],size=0;
  for(const item of embeds) {
    const s=item.title.length+item.footer.text.length+
      item.fields.reduce((n,f)=>n+f.name.length+f.value.length,0);
    if(current.length>0&&(current.length>=EMBEDS_PER_MESSAGE||size+s>MESSAGE_CHAR_LIMIT)) {
      chunks.push(current); current=[]; size=0;
    }
    current.push(item); size+=s;
  }
  if(current.length) chunks.push(current);
  return chunks;
}

async function botPost(channelId,botToken,payload) {
  const body=JSON.stringify(payload);
  for(let attempt=0;;attempt++) {
    try {
      const {response,error}=await safeFetch(
        `${DISCORD_API}/channels/${channelId}/messages`,
        { method:"POST",
          headers:{"Content-Type":"application/json","Authorization":`Bot ${botToken}`},
          body },
        DISCORD_TIMEOUT_MS,
      );
      if(error) { if(attempt>=DISCORD_MAX_RETRIES) return false; await sleep(DISCORD_RETRY_MS); continue; }
      await response.body?.cancel().catch(()=>{});
      if(response.ok) return true;
      if(response.status===429) {
        const ra=Number(response.headers.get("retry-after")||0);
        const wait=Math.min((ra>0?ra*1_000:DISCORD_RETRY_MS),DISCORD_MAX_RETRY_MS);
        if(attempt>=DISCORD_MAX_RETRIES) return false;
        await sleep(wait); continue;
      }
      if(attempt>=DISCORD_MAX_RETRIES) return false;
      await sleep(DISCORD_RETRY_MS);
    } catch { if(attempt>=DISCORD_MAX_RETRIES) return false; await sleep(DISCORD_RETRY_MS); }
  }
}

async function postEmbeds(env,embeds,mentionId=null) {
  const {DISCORD_BOT_TOKEN:token,DISCORD_CHANNEL_ID:channelId}=env;
  if(!token||!channelId) return false;
  const chunks=chunkEmbeds(embeds);
  for(let i=0;i<chunks.length;i++) {
    const payload={embeds:chunks[i],allowed_mentions:{parse:[]}};
    if(i===0&&mentionId) { payload.content=`<@${mentionId}>`; payload.allowed_mentions.users=[mentionId]; }
    if(!(await botPost(channelId,token,payload))) return false;
  }
  return true;
}

const mentionIdOf  = (env) => /^\d{5,25}$/.test(String(env.ALERT_MENTION??""))?String(env.ALERT_MENTION):null;
const needsMention = (e) => (e.event==="down"||e.event==="reminder")&&!e.check.advisory;

// -- DNS Resolver --------------------------------------------------------------
class BudgetError extends Error {}

function createResolver(budget) {
  const cache=new Map(); let used=0;
  async function lookup(name,type) {
    try { return await dnsQuery(DNS_PRIMARY,name,type); }
    catch(primaryError) {
      if(used>=budget) throw primaryError;
      used+=1;
      try { return await dnsQuery(DNS_FALLBACK,name,type); } catch { throw primaryError; }
    }
  }
  return {
    budget,
    used:()=>used,
    remaining:()=>budget-used,
    query(name,type) {
      const key=`${host(name)}|${type}`;
      const cached=cache.get(key);
      if(cached) return cached;
      if(used>=budget) return Promise.reject(new BudgetError("DNS query budget reached"));
      used+=1;
      const promise=lookup(host(name),type);
      cache.set(key,promise);
      return promise;
    },
  };
}

async function dnsQuery(endpoint,name,type) {
  const url=`${endpoint}?name=${encodeURIComponent(name)}&type=${type}`;
  const response=await fetchWithTimeout(url,{headers:{accept:"application/dns-json"}},CHECK_TIMEOUT_MS);
  if(!response.ok) { await response.body?.cancel().catch(()=>{}); throw new Error(`DNS HTTP ${response.status}`); }
  const json=await response.json();
  if(json.Status===2) throw new Error(`SERVFAIL for ${name}`);
  return json.Answer??[];
}

const txtValue = (data) => String(data).replace(/"\s*"/g,"").replace(/^"|"$/g,"").trim();

function decodeCaa(data) {
  const text=String(data).trim();
  if(!text.startsWith("\\#")) return text;
  const bytes=(text.split(/\s+/).slice(2).join("").match(/../g)??[]).map(p=>parseInt(p,16));
  const tagLength=bytes[1]??0;
  const tag=String.fromCharCode(...bytes.slice(2,2+tagLength));
  const value=String.fromCharCode(...bytes.slice(2+tagLength));
  return `${bytes[0]??0} ${tag} "${value}"`;
}

function recordValue(type,data) {
  switch(type) {
    case"TXT":  return txtValue(data);
    case"CAA":  return decodeCaa(data);
    case"CNAME":case"NS": return host(data);
    case"MX":  { const[pref,target]=String(data).trim().split(/\s+/); return `${pref} ${host(target??"")}`; }
    default:   return String(data).trim().toLowerCase();
  }
}

async function lookupTxt(resolver,name) {
  const answers=await resolver.query(name,DNS_TYPES.TXT);
  return answers.filter(a=>a.type===DNS_TYPES.TXT).map(a=>txtValue(a.data));
}

function typesFor(name) {
  if(name===DOMAIN)                   return ["A","AAAA","MX","TXT","NS","CAA"];
  if(name===MAIL_DOMAIN)             return ["A","AAAA","MX","TXT"];
  if(/_domainkey\./i.test(name))     return ["TXT","CNAME"];
  if(/(^|\.)_/.test(name))           return ["TXT"];
  return ["A","TXT"];
}

function referencedHosts(type,value) {
  let raw;
  if(type==="CNAME"||type==="NS") raw=[value];
  else if(type==="MX") raw=[value.split(" ")[1]];
  else if(type==="TXT"&&isSpf(value))
    raw=value.toLowerCase().split(/\s+/)
      .map(t=>t.replace(/^[+\-~?]/,"").match(/^(?:include:|redirect=|a:|mx:)([^/]+)/)?.[1]);
  else return [];
  return(raw??[]).filter(Boolean).map(host).filter(n=>!n.includes("%")&&inDomain(n));
}

async function fetchName(resolver,name,types=typesFor(name)) {
  if(resolver.remaining()-CHECK_RESERVE<types.length) return null;
  const results=await Promise.all(types.map(async(type)=>{
    try { return {type,answers:await resolver.query(name,DNS_TYPES[type])}; }
    catch(error) { return {type,error}; }
  }));
  const sets={},errors=[],succeeded=new Set();
  let addressSeen=false;
  const take=(type,answers)=>{
    succeeded.add(type);
    for(const answer of answers) {
      if(answer.type===DNS_TYPES.A||answer.type===DNS_TYPES.AAAA) addressSeen=true;
      const recordType=TYPE_NAMES[answer.type];
      if(!recordType||host(answer.name)!==name) continue;
      (sets[recordType]??=new Set()).add(recordValue(recordType,answer.data));
    }
  };
  for(const{type,answers,error}of results) { if(error) errors.push(`${type}: ${error.message}`); else take(type,answers); }
  if(types.includes("A")&&!types.includes("AAAA")&&(sets.A?.size??0)>0&&resolver.remaining()>CHECK_RESERVE) {
    try { take("AAAA",await resolver.query(name,DNS_TYPES.AAAA)); } catch(e) { errors.push(`AAAA: ${e.message}`); }
  }
  const values={};
  for(const type of succeeded) values[type]=[...(sets[type]??[])].sort();
  if(succeeded.size>0) values.CNAME=[...(sets.CNAME??[])].sort();
  let dangling=false;
  if((values.CNAME?.length??0)>0&&succeeded.has("A")&&!addressSeen) {
    if(succeeded.has("AAAA")) { dangling=true; }
    else {
      try { const extra=await resolver.query(name,DNS_TYPES.AAAA); dangling=!extra.some(a=>a.type===DNS_TYPES.A||a.type===DNS_TYPES.AAAA); } catch {}
    }
  }
  return {name,values,errors,dangling};
}

function parseIgnore(env) {
  return new Set(String(env.IGNORE_CHANGES??"").split(",").map(e=>e.trim()).filter(Boolean)
    .map(e=>{ const[label,type=""]= e.split("|"); return `${toName(label)}|${type.trim().toUpperCase()}`; }));
}

function buildSeedNames(env,state,ct) {
  const extra     =String(env.EXTRA_NAMES??"").split(",").map(l=>l.trim()).filter(Boolean).map(toName);
  const remembered=Object.keys(state.records??{}).map(k=>k.split("|")[0]);
  const mailSeeds =[MAIL_DOMAIN,...MAIL_COMMON_LABELS.map(l=>`${l}.${MAIL_DOMAIN}`)];
  return[DOMAIN,...extra,...remembered,...(ct?.live??[]),...COMMON_LABELS.map(toName),...mailSeeds];
}

async function discover(resolver,seeds,probeNames=[]) {
  const queue=[],seen=new Set();
  const enqueue=(name)=>{ const c=host(name); if(!seen.has(c)&&queue.length<MAX_NAMES){ seen.add(c); queue.push(c); } };
  seeds.forEach(enqueue);
  const probeOnly=new Set(probeNames.map(host).filter(n=>!seen.has(n)));
  probeNames.forEach(enqueue);
  const records=new Map(),skippedNames=[];
  for(let i=0;i<queue.length;i++) {
    if(probeOnly.has(queue[i])) {
      const probe=await fetchName(resolver,queue[i],["A"]);
      if(!probe){ skippedNames.push(queue[i]); continue; }
      if((probe.values.A?.length??0)+(probe.values.CNAME?.length??0)===0) continue;
    }
    const record=await fetchName(resolver,queue[i]);
    if(!record){ skippedNames.push(queue[i]); continue; }
    records.set(record.name,record);
    for(const[type,values]of Object.entries(record.values))
      for(const value of values) referencedHosts(type,value).forEach(enqueue);
  }
  return{records,skippedNames};
}

function snapshotOf(records) {
  const out={};
  for(const{name,values}of records.values())
    for(const[type,vals]of Object.entries(values)) out[`${name}|${type}`]=vals;
  return out;
}

function buildInventoryLines(records) {
  const lines=[];
  for(const{name,values}of records.values()) {
    const parts=Object.entries(values).filter(([,v])=>v.length>0).map(([t,v])=>`${t}x${v.length}`);
    if(parts.length) lines.push(`${shortName(name)}: ${parts.join(" ")}`);
  }
  return lines.length?lines:["No records found"];
}

function packLines(lines,maxChars) {
  const chunks=[]; let current="";
  for(const line of lines) {
    if(current&&current.length+line.length+1>maxChars){ chunks.push(current); current=""; }
    current+=`${current?"\n":""}${line}`;
  }
  if(current) chunks.push(current);
  return chunks;
}

// -- DNS drift -----------------------------------------------------------------
function evaluateDrift(state,current,threshold,ignored) {
  const baselining=!state.records;
  const records={...state.records}, pending={...state.pending}, changes=[];
  for(const[key,values]of Object.entries(current)) {
    const base=records[key]??[];
    if(sameList(values,base)){ delete pending[key]; continue; }
    const adopt=()=>{ if(values.length>0) records[key]=values; else delete records[key]; delete pending[key]; };
    if(baselining){ adopt(); continue; }
    const runs=pending[key]&&sameList(pending[key].values,values)?pending[key].runs+1:1;
    if(runs>=threshold) {
      if(!ignored.has(key)&&!ignored.has(`${key.split("|")[0]}|`))
        changes.push({key,added:values.filter(v=>!base.includes(v)),removed:base.filter(v=>!values.includes(v))});
      adopt();
    } else { pending[key]={values,runs}; }
  }
  if(!baselining) {
    for(const key of Object.keys(state.records??{})) {
      if(key in current) continue;
      if(ignored.has(key)||ignored.has(`${key.split("|")[0]}|`)){ delete records[key]; continue; }
      const base=records[key]??[];
      if(base.length===0){ delete records[key]; continue; }
      const runs=pending[key]&&sameList(pending[key].values,[])?pending[key].runs+1:1;
      if(runs>=threshold){ changes.push({key,added:[],removed:base}); delete records[key]; delete pending[key]; }
      else pending[key]={values:[],runs};
    }
  }
  return{baselining,records,pending,changes};
}

function buildChangeEmbed({key,added,removed}) {
  const[name,type]=key.split("|");
  return embed({
    title:`DNS change: ${shortName(name)} ${type}`,
    color:COLORS.change,
    fields:[
      {name:"Added",   value:added.length>0?added.join("\n"):"none"},
      {name:"Removed", value:removed.length>0?removed.join("\n"):"none"},
    ],
  });
}

// -- CT logs -------------------------------------------------------------------
function parseCtDate(value) {
  if(!value) return null;
  const text=String(value);
  const ms=Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(text)?text:`${text}Z`);
  return Number.isFinite(ms)?ms:null;
}

function parseCt(rows,domain,nowMs) {
  const names=new Set(); let notAfter=null;
  for(const row of rows) {
    const end=parseCtDate(row?.not_after);
    const recent=end!==null&&end>=nowMs-7*DAY_MS;
    for(const line of String(row?.name_value??"").split("\n")) {
      const raw=host(line), name=raw.replace(/^\*\./,"");
      if(name===domain) {
        if(!raw.startsWith("*.")&&end!==null&&(notAfter===null||end>notAfter)) notAfter=end;
      } else if(recent&&inDomain(name)&&/^[a-z0-9_.-]+$/.test(name)) { names.add(name); }
    }
  }
  return{names:[...names].sort().slice(0,CT_MAX_NAMES),notAfter};
}

async function crtshRows(query) {
  const url=`https://crt.sh/?q=${encodeURIComponent(query)}&output=json`;
  const response=await fetchWithTimeout(url,{headers:{accept:"application/json"}},CT_TIMEOUT_MS);
  if(!response.ok){ await response.body?.cancel().catch(()=>{}); throw new Error(`crt.sh HTTP ${response.status}`); }
  if(Number(response.headers.get("content-length")??0)>4_000_000){ await response.body?.cancel().catch(()=>{}); throw new Error("crt.sh response too large"); }
  const text=await response.text();
  if(text.length>4_000_000) throw new Error("crt.sh response too large");
  const rows=JSON.parse(text);
  if(!Array.isArray(rows)) throw new Error("crt.sh unexpected data");
  return rows;
}

async function fetchCt(domain,nowMs) {
  const found=parseCt(await crtshRows(`%.${domain}`),domain,nowMs);
  if(found.notAfter!==null) return found;
  const apex=parseCt(await crtshRows(domain),domain,nowMs);
  return{names:[...new Set([...found.names,...apex.names])].sort().slice(0,CT_MAX_NAMES),notAfter:apex.notAfter};
}

async function refreshCt(previous,nowMs) {
  const old=previous??null;
  const daysLeft=old?.notAfter!=null?(old.notAfter-nowMs)/DAY_MS:null;
  const every=daysLeft!==null&&daysLeft<CERT_WATCH_DAYS?CT_URGENT_REFRESH_MS:CT_REFRESH_MS;
  if(old&&nowMs-old.fetchedAt<every) return old;
  try {
    const fresh=await fetchCt(DOMAIN,nowMs);
    return{fetchedAt:nowMs,names:fresh.names,live:old?.live??[],notAfter:fresh.notAfter??old?.notAfter??null};
  } catch(err) { console.error("CT lookup failed:",err); return old; }
}

// -- Individual checks ---------------------------------------------------------
const skipped   = (detail) => ({ok:true,skipped:true,detail});
const failure   = (err,fallback) =>
  err instanceof BudgetError?skipped("skipped: DNS query budget reached"):{ok:false,detail:err?.message||fallback};

const budgetSkip   = () => skipped("skipped: DNS query budget reached");
const lookupFailed = (apex,type) => ({ok:false,detail:apex.errors.find(m=>m.startsWith(`${type}:`))?? `${type} lookup failed`});

function apexOf(ctx){ return ctx.records.get(DOMAIN); }
function mailOf(ctx){ return ctx.records.get(MAIL_DOMAIN); }

function checkApex(ctx) {
  const apex=apexOf(ctx); if(!apex) return budgetSkip();
  const nA=apex.values.A?.length??0,nAAAA=apex.values.AAAA?.length??0,nCNAME=apex.values.CNAME?.length??0;
  if(nA+nAAAA+nCNAME>0) {
    const parts=[]; if(nA) parts.push(`${nA} A`); if(nAAAA) parts.push(`${nAAAA} AAAA`); if(nCNAME) parts.push(`${nCNAME} CNAME`);
    const stack=nA>0&&nAAAA>0?" (dual-stack)":nAAAA>0?" (IPv6-only)":"";
    return{ok:true,detail:`${parts.join(", ")}${stack}`};
  }
  return{ok:false,detail:apex.errors[0]??`No A/AAAA/CNAME for ${DOMAIN}`};
}

function checkMx(ctx) {
  const mail=mailOf(ctx); if(!mail) return skipped("skipped: mail not discovered");
  const mx=mail.values.MX; if(!mx) return lookupFailed(mail,"MX");
  if(mx.length===0) return{ok:true,detail:"none configured"};
  if(mx.length===1&&/^0\s+\.?$/.test(mx[0])) return{ok:true,detail:"null MX (RFC 7505)"};
  const ipMx=mx.filter(v=>/\s+\d{1,3}\.\d{1,3}\./.test(v));
  if(ipMx.length>0) return{ok:false,detail:`MX points to IP: ${ipMx.join(", ")}`};
  const provider=detectMailProvider(mx);
  return{ok:true,detail:`${mx.length} MX on ${MAIL_DOMAIN}${provider?` (${provider.name})`:""}` };
}

function detectMailProvider(mxValues) {
  const hosts=mxValues.map(v=>v.split(" ")[1]??"");
  return MAIL_PROVIDERS.find(p=>hosts.some(h=>h===p.match||h.endsWith(`.${p.match}`)));
}

async function walkSpf(name,walk,depth=0,from=null) {
  const domain=host(name);
  if(depth>SPF_MAX_DEPTH){ walk.problems.add(`SPF chain deeper than ${SPF_MAX_DEPTH} at ${domain}`); return; }
  if(walk.stack.has(domain)){ walk.problems.add(`SPF loop: ${[...walk.stack,domain].join(" -> ")}`); return; }
  walk.stack.add(domain); walk.visited.add(domain);
  try {
    const txt=await lookupTxt(walk.resolver,domain);
    const spf=[...new Set(txt.filter(isSpf))];
    walk.trace[domain]={spf,otherTxt:txt.length-spf.length};
    if(spf.length===0){ walk.problems.add(from?`No SPF at ${domain} (included by ${from})`:`No SPF at ${domain}`); return; }
    if(spf.length>1){ walk.problems.add(`${spf.length} SPF records at ${domain}`); return; }
    const terms=spf[0].trim().split(/\s+/).slice(1).map(t=>t.toLowerCase());
    if(depth===0) {
      const allTerm=terms.find(t=>/^[+\-~?]?all$/.test(t));
      if(!allTerm&&!terms.some(t=>t.startsWith("redirect="))) walk.warnings.add(`${domain} has no ~all or -all`);
      else if(allTerm==="+all") walk.problems.add(`${domain} uses +all`);
      else if(allTerm==="~all") walk.warnings.add(`${domain} uses ~all; consider -all`);
      else if(allTerm==="?all") walk.warnings.add(`${domain} uses ?all`);
    }
    for(const term of terms) {
      if(term==="all"||term==="+all") continue;
      const mech=term.replace(/^[+\-~?]/,"");
      if(/^(include:|redirect=)/.test(mech)) {
        walk.lookups++;
        const target=host(mech.replace(/^(include:|redirect=)/,""));
        if(target&&!target.includes("%")) await walkSpf(target,walk,depth+1,domain);
      } else if(/^(a|mx|exists)([:/]|$)/.test(mech)) { walk.lookups++; }
      else if(/^ptr([:/]|$)/.test(mech)) { walk.lookups++; walk.warnings.add(`${domain} uses ptr (deprecated)`); }
    }
  } finally { walk.stack.delete(domain); }
}

async function checkSpf(resolver,domain,requiredProvider) {
  try {
    const walk={resolver,visited:new Set(),stack:new Set(),problems:new Set(),warnings:new Set(),trace:{},lookups:0};
    await walkSpf(domain,walk);
    if(walk.lookups>SPF_MAX_LOOKUPS) walk.problems.add(`${walk.lookups} DNS lookups (limit ${SPF_MAX_LOOKUPS})`);
    if(requiredProvider&&!walk.visited.has(host(requiredProvider)))
      (SPF_REQUIRE_PROVIDER?walk.problems:walk.warnings).add(`Chain does not reach ${requiredProvider}`);
    if(walk.problems.size>0) {
      const traceLines=Object.entries(walk.trace).map(([n,{spf,otherTxt}])=>
        spf.length>0?`${n}: ${spf.map(r=>`"${r}"`).join(" | ")}`:`${n}: no SPF (${otherTxt} other TXT)`);
      return{ok:false,detail:`${[...walk.problems].join("; ")}\nTrace:\n${traceLines.join("\n")}`};
    }
    const chain=[...walk.visited].join(" -> "), warnings=[...walk.warnings];
    return{ok:true,detail:warnings.length>0?`${chain} (${warnings.join("; ")})`:chain};
  } catch(err){ return failure(err,"SPF lookup failed"); }
}

async function checkDmarcRecord(resolver,domain) {
  try {
    const name=`_dmarc.${domain}`;
    const records=(await lookupTxt(resolver,name)).filter(t=>/^v=dmarc1\s*(;|$)/i.test(t));
    if(records.length===0) return{ok:false,missing:true,detail:`No DMARC at ${name}`};
    if(records.length>1) return{ok:false,detail:`${records.length} DMARC records at ${name}`};
    const rec=records[0];
    const policy=rec.match(/;\s*p=(none|quarantine|reject)\b/i);
    if(!policy) return{ok:false,detail:`DMARC at ${name} has no p= policy`};
    const policyValue=policy[1].toLowerCase();
    const pctMatch=rec.match(/;\s*pct=(\d+)/i), pctValue=pctMatch?Number(pctMatch[1]):100;
    const sp=rec.match(/;\s*sp=(none|quarantine|reject)\b/i);
    const adkim=rec.match(/;\s*adkim=([rs])/i)?.[1]?.toLowerCase();
    const aspf =rec.match(/;\s*aspf=([rs])/i)?.[1]?.toLowerCase();
    const notes=[];
    if(pctValue<100) notes.push(`pct=${pctValue}`);
    if(sp) notes.push(`sp=${sp[1].toLowerCase()}`);
    if(adkim) notes.push(`adkim=${adkim}`);
    if(aspf) notes.push(`aspf=${aspf}`);
    if(policyValue==="none") notes.push("p=none is monitoring-only");
    return{ok:policyValue!=="none",detail:`p=${policyValue}${notes.length?`, ${notes.join(", ")}`:""}` };
  } catch(err){ return failure(err,"DMARC lookup failed"); }
}

async function checkDmarc(ctx) {
  const mail=mailOf(ctx); if(!mail) return skipped("skipped: mail not discovered");
  const mailInUse=(mail.values.MX??[]).length>0||(mail.values.TXT??[]).some(isSpf);
  const result=await checkDmarcRecord(ctx.resolver,MAIL_DOMAIN);
  return result.missing&&!mailInUse?{ok:true,detail:"not used"}:result;
}

async function checkDkim(ctx) {
  const mail=mailOf(ctx); if(!mail) return skipped("skipped: mail not discovered");
  const mx=mail.values.MX??[], txt=mail.values.TXT??[];
  if(mx.length===0&&!txt.some(isSpf)) return{ok:true,detail:"not used (no MX/SPF)"};
  const found=[],checked=new Set();
  async function resolveDkimAt(name,depth=0,viaCname=false) {
    if(depth>3||ctx.resolver.remaining()<=CHECK_RESERVE) return{found:false,viaCname};
    const txtAnswers=await ctx.resolver.query(name,DNS_TYPES.TXT);
    const txts=txtAnswers.filter(a=>a.type===DNS_TYPES.TXT).map(a=>txtValue(a.data));
    if(txts.some(isDkim)) return{found:true,viaCname};
    const discovered=ctx.records.get(name);
    const cnames=discovered?.values?.CNAME??[];
    let cnameTarget=cnames[0]??null;
    if(!cnameTarget&&ctx.resolver.remaining()>CHECK_RESERVE) {
      const cnameAnswers=await ctx.resolver.query(name,DNS_TYPES.CNAME);
      cnameTarget=cnameAnswers.find(a=>a.type===DNS_TYPES.CNAME)?.data??null;
      if(cnameTarget) cnameTarget=host(cnameTarget);
    }
    if(!cnameTarget) return{found:false,viaCname};
    return resolveDkimAt(cnameTarget,depth+1,true);
  }
  for(const[name]of ctx.records.entries()) {
    if(!/_domainkey\./i.test(name)) continue;
    const selector=name.split("._domainkey.")[0];
    const baseDomain=name.includes(`._domainkey.${MAIL_DOMAIN}`)?MAIL_DOMAIN:DOMAIN;
    const dkimName=`${selector}._domainkey.${baseDomain}`;
    if(checked.has(dkimName)) continue; checked.add(dkimName);
    const label=selector.replace(new RegExp(`\\.${escapeRe(DOMAIN)}$|\\.${escapeRe(MAIL_DOMAIN)}$`),"");
    try { const{found:ok,viaCname}=await resolveDkimAt(dkimName); if(ok&&!found.some(e=>e.label===label)) found.push({label,viaCname}); } catch{}
  }
  const budget=Math.min(DKIM_MAX_PROBES,ctx.resolver.remaining()-CHECK_RESERVE);
  let probes=0;
  for(const selector of DKIM_SELECTORS) {
    if(probes>=budget) break; probes++;
    for(const base of[MAIL_DOMAIN,DOMAIN]) {
      const dkimName=`${selector}._domainkey.${base}`;
      if(checked.has(dkimName)) continue; checked.add(dkimName);
      try { const{found:ok,viaCname}=await resolveDkimAt(dkimName); if(ok){ if(!found.some(e=>e.label===selector)) found.push({label:selector,viaCname}); break; } } catch{}
    }
  }
  if(found.length===0) return{ok:false,detail:`No DKIM found (probed: ${[...checked].map(n=>n.split("._domainkey")[0]).join(", ")})`};
  return{ok:true,detail:`Selector${found.length===1?"":"s"}: ${found.map(({label,viaCname})=>viaCname?`${label} (CNAME)`:label).join(", ")}`};
}

function checkSpfRecord(ctx) {
  const mail=mailOf(ctx); if(!mail) return skipped("skipped: mail not discovered");
  const txt=mail.values.TXT; if(!txt) return lookupFailed(mail,"TXT");
  const mx=mail.values.MX??[];
  if(mx.length===0&&!txt.some(isSpf)) return{ok:true,detail:"not used"};
  return checkSpf(ctx.resolver,MAIL_DOMAIN,detectMailProvider(mx)?.spf);
}

function checkCaa(ctx) {
  const apex=apexOf(ctx); if(!apex) return budgetSkip();
  const caa=apex.values.CAA; if(!caa) return lookupFailed(apex,"CAA");
  if(caa.length===0) return{ok:false,detail:`No CAA records for ${DOMAIN}`};
  const hasIssueRestrict=caa.some(v=>/ issue ";"/i.test(v));
  const hasIssue        =caa.some(v=>/ issue "/i.test(v)&&!/ issuewild "/i.test(v));
  const hasIssuewild    =caa.some(v=>/ issuewild "/i.test(v));
  const iodefRecords    =caa.filter(v=>/ iodef "/i.test(v));
  const hasHttpsIodef   =iodefRecords.some(v=>/iodef\s+"https:\/\//i.test(v));
  const hasMailtoIodef  =iodefRecords.some(v=>/iodef\s+"mailto:/i.test(v));
  const hasBareIodef    =iodefRecords.length>0&&!hasHttpsIodef&&!hasMailtoIodef;
  const issueNames=caa.filter(v=>/ issue "/i.test(v)&&!/ issuewild "/i.test(v)&&!/ issue ";"/i.test(v)).map(v=>v.match(/ issue "([^"]+)"/i)?.[1]).filter(Boolean);
  const issuewildNames=caa.filter(v=>/ issuewild "/i.test(v)&&!/ issuewild ";"/i.test(v)).map(v=>v.match(/ issuewild "([^"]+)"/i)?.[1]).filter(Boolean);
  const tags=[];
  if(hasIssueRestrict) tags.push('issue ";": no CA authorised');
  else if(hasIssue) tags.push(issueNames.length?`issue: ${issueNames.join(", ")}` :"issue");
  if(hasIssuewild) tags.push(issuewildNames.length?`issuewild: ${issuewildNames.join(", ")}`:"issuewild");
  if(hasHttpsIodef)       tags.push("iodef (HTTPS relay)");
  else if(hasMailtoIodef) tags.push("iodef (mailto)");
  else if(hasBareIodef)   tags.push("iodef (bare hostname)");
  else                    tags.push("no iodef");
  if(!hasIssue&&!hasIssuewild) tags.push("no issue/issuewild");
  return{ok:hasIssue||hasIssuewild,detail:tags.join(", ")};
}

function checkCnames(ctx) {
  const all=[...ctx.records.values()].filter(r=>(r.values.CNAME?.length??0)>0);
  const dangling=all.filter(r=>r.dangling&&!TAKEOVER_FINGERPRINTS.some(fp=>(r.values.CNAME??[]).some(c=>fp.match.test(c)))).map(r=>shortName(r.name));
  if(dangling.length>0) return{ok:false,detail:`Dangling CNAME targets: ${dangling.join(", ")}`};
  return{ok:true,detail:all.length>0?`${all.length} CNAME${all.length===1?"":"s"} resolve`:"none"};
}

function checkTakeover(ctx) {
  const dangerous=[];
  for(const record of ctx.records.values()) {
    if(!record.dangling) continue;
    for(const cname of record.values.CNAME??[]) {
      const fp=TAKEOVER_FINGERPRINTS.find(f=>f.match.test(cname));
      if(fp) dangerous.push(`${shortName(record.name)} -> ${cname} (${fp.service})`);
    }
  }
  if(dangerous.length===0) return{ok:true,detail:"no high-risk dangling CNAMEs"};
  return{ok:false,detail:`Potential takeover:\n${dangerous.join("\n")}`};
}

function checkCert(ctx) {
  if(ctx.certNotAfter==null) return skipped("skipped: no cert date yet");
  const days=Math.floor((ctx.certNotAfter-ctx.nowMs)/DAY_MS);
  if(!ctx.certTrusted) {
    if(days<0) return skipped("skipped: CT logs only have an expired cert");
    return{ok:true,detail:`${days} days left (CT logs, informational)`};
  }
  if(days<0) return{ok:false,detail:`Certificate expired ${-days} day${days===-1?"":"s"} ago`};
  if(days<CERT_MIN_DAYS) return{ok:false,detail:`Certificate expires in ${days} day${days===1?"":"s"}`};
  return{ok:true,detail:`${days} days left`};
}

function checkCertSoon(ctx) {
  const days=Math.floor((ctx.certNotAfter-ctx.nowMs)/DAY_MS);
  if(days>=CERT_MIN_DAYS&&days<CERT_WARN_DAYS) return{ok:false,detail:`Certificate expires in ${days} days`};
  return{ok:true,detail:`${days} days left`};
}

function checkLatencyTrend(perf,nowMs) {
  if(!perf||perf.length===0) return skipped("skipped: no perf data yet");
  const cut1=nowMs-3*DAY_MS, cut2=nowMs-7*DAY_MS;
  const recent=perf.filter(s=>s[0]*60_000>=cut1&&s[1]>0).map(s=>s[1]);
  const base  =perf.filter(s=>s[0]*60_000>=cut2&&s[0]*60_000<cut1&&s[1]>0).map(s=>s[1]);
  if(base.length<LATENCY_MIN_BASELINE) return skipped(`skipped: need ${LATENCY_MIN_BASELINE} baseline samples`);
  if(recent.length===0) return skipped("skipped: no recent samples");
  const recentMedian=median(recent), baseMedian=median(base);
  if(baseMedian===0) return skipped("skipped: baseline median is zero");
  const ratio=recentMedian/baseMedian;
  if(ratio>=LATENCY_WARN_FACTOR) return{ok:false,detail:`${recentMedian} ms (3d) is ${ratio.toFixed(1)}x baseline ${baseMedian} ms`};
  return{ok:true,detail:`${recentMedian} ms (3d) vs ${baseMedian} ms baseline`};
}

async function checkContentDrift(storedHash,storedEtag) {
  try {
    const headers={"user-agent":"iodef-relay-worker-content-watch"};
    if(storedEtag) headers["if-none-match"]=storedEtag;
    const response=await fetchWithTimeout(SITE_URL,{headers},CHECK_TIMEOUT_MS);
    if(response.status===304){ await response.body?.cancel().catch(()=>{}); return{ok:true,detail:"unchanged (304)",newHash:storedHash,newEtag:storedEtag}; }
    if(!response.ok){ await response.body?.cancel().catch(()=>{}); return skipped(`skipped: HTTP ${response.status}`); }
    const content=await readPrefix(response,CONTENT_SAMPLE_BYTES);
    const newEtag=response.headers.get("etag")??null;
    const hash=await hashContent(content);
    if(!storedHash) return{ok:true,detail:"baseline recorded",newHash:hash,newEtag,first:true};
    if(hash!==storedHash) return{ok:false,detail:"Page content changed (possible defacement)",newHash:hash,newEtag};
    return{ok:true,detail:"content unchanged",newHash:hash,newEtag};
  } catch(err){ return failure(err,"Content-drift check failed"); }
}

async function checkBimi(ctx) {
  const mail=mailOf(ctx); if(!mail) return skipped("skipped: mail not discovered");
  if((mail.values.MX??[]).length===0) return skipped("skipped: no MX");
  if(ctx.resolver.remaining()<=CHECK_RESERVE) return skipped("skipped: DNS budget");
  try {
    const name=`default._bimi.${DOMAIN}`;
    const records=await lookupTxt(ctx.resolver,name);
    const bimi=records.find(r=>/^v=bimi1(\s*;|$)/i.test(r));
    if(!bimi) return{ok:false,detail:`No BIMI at ${name}`};
    const l=bimi.match(/;\s*l=([^\s;]+)/i)?.[1]??"";
    const a=bimi.match(/;\s*a=([^\s;]+)/i)?.[1]??"";
    if(!l) return{ok:false,detail:"BIMI missing l= (logo URL)"};
    const parts=[`l=${clip(l,60)}`];
    if(a) parts.push(`a=${clip(a,60)} (VMC)`);
    return{ok:true,detail:parts.join(", ")};
  } catch(err){ return failure(err,"BIMI check failed"); }
}

async function checkTlsa(ctx) {
  const mail=mailOf(ctx); if(!mail) return skipped("skipped: mail not discovered");
  if((mail.values.MX??[]).length===0) return skipped("skipped: no MX");
  if(ctx.resolver.remaining()<=CHECK_RESERVE) return skipped("skipped: DNS budget");
  try {
    const mxHost=(mail.values.MX[0]??"").split(" ")[1];
    if(!mxHost) return skipped("skipped: no MX host");
    const name=`_25._tcp.${mxHost}`;
    const answers=await ctx.resolver.query(name,DNS_TYPES.TLSA);
    const tlsa=answers.filter(a=>a.type===DNS_TYPES.TLSA);
    if(tlsa.length===0) return{ok:false,detail:`No TLSA at ${name} (DANE not configured)`};
    return{ok:true,detail:`${tlsa.length} TLSA record${tlsa.length===1?"":"s"} at ${name}`};
  } catch(err){ return failure(err,"TLSA check failed"); }
}

async function checkIpv6(ctx) {
  const apex=apexOf(ctx); if(!apex) return skipped("skipped: apex not discovered");
  const aaaa=apex.values.AAAA??[];
  if(aaaa.length===0) return{ok:false,detail:`No AAAA records - IPv6 not supported`};
  if(ctx.resolver.remaining()<=CHECK_RESERVE) return{ok:true,detail:`${aaaa.length} AAAA (not probed)`};
  try {
    const ac=new AbortController(), tid=setTimeout(()=>ac.abort(),5_000);
    const r=await fetch(SITE_URL,{method:"HEAD",signal:ac.signal,headers:{"user-agent":"domainguard-ipv6"}});
    clearTimeout(tid); r.body?.cancel().catch(()=>{});
    return{ok:r.ok,detail:`${aaaa.length} AAAA, HTTP ${r.status}`};
  } catch{ return{ok:false,detail:`${aaaa.length} AAAA but site unreachable over IPv6`}; }
}

async function checkTlsVersion() {
  try {
    const ac=new AbortController(), tid=setTimeout(()=>ac.abort(),5_000);
    const r=await fetch(`http://${DOMAIN}/`,{method:"HEAD",redirect:"manual",signal:ac.signal,headers:{"user-agent":"domainguard-tls"}});
    clearTimeout(tid); r.body?.cancel().catch(()=>{});
    const loc=r.headers.get("location")??"";
    if(r.status>=300&&r.status<400&&/^https:\/\//i.test(loc)) return{ok:true,detail:`HTTP->HTTPS redirect (${r.status})`};
    if(r.status===0||r.status>=400) return{ok:false,detail:`http:// probe failed (HTTP ${r.status||"timeout"})`};
    return{ok:false,detail:`http://${DOMAIN}/ no HTTPS redirect (HTTP ${r.status})`};
  } catch(err){ return failure(err,"TLS probe failed"); }
}

async function checkDnssecDirect() {
  try {
    const url=`${DNS_PRIMARY}?name=${encodeURIComponent(DOMAIN)}&type=SOA`;
    const r=await fetchWithTimeout(url,{headers:{accept:"application/dns-json"}},CHECK_TIMEOUT_MS);
    if(!r.ok){ await r.body?.cancel().catch(()=>{}); return skipped(`skipped: DNSSEC HTTP ${r.status}`); }
    const json=await r.json();
    if(json.AD===true) return{ok:true,detail:"AD flag set - DNSSEC validated"};
    const dnskeyUrl=`${DNS_PRIMARY}?name=${encodeURIComponent(DOMAIN)}&type=DNSKEY`;
    const dr=await fetchWithTimeout(dnskeyUrl,{headers:{accept:"application/dns-json"}},CHECK_TIMEOUT_MS);
    if(dr.ok){ const dj=await dr.json(); if((dj.Answer?.length??0)>0) return{ok:false,detail:"DNSKEY exists but AD flag not set - misconfigured"}; }
    else { await dr.body?.cancel().catch(()=>{}); }
    return{ok:false,detail:"DNSSEC not configured"};
  } catch(err){ return failure(err,"DNSSEC check failed"); }
}

function mtaStsBasicResult(ctx) {
  const mail=mailOf(ctx); if(!mail) return skipped("skipped: mail not discovered");
  const mx=mail.values.MX??[];
  if(mx.length===0) return{ok:true,detail:"not used (no MX)"};
  const mtaName=`_mta-sts.${DOMAIN}`;
  const record=ctx.records.get(mtaName);
  const txts=record?.values?.TXT??[];
  const stsEntry=txts.find(v=>/^v=STSv1(\s*;|$)/i.test(v));
  if(!stsEntry) return{ok:false,detail:`No _mta-sts TXT at ${mtaName}`};
  const id=stsEntry.match(/;\s*id=([^\s;]+)/i)?.[1]??"unknown";
  return{ok:true,detail:`TXT ok (id=${id}); policy pending`,_needsPolicyFetch:true};
}

async function fetchMtaStsPolicy() {
  try {
    const url=`https://mta-sts.${DOMAIN}/.well-known/mta-sts.txt`;
    const response=await fetchWithTimeout(url,{headers:{"user-agent":"domainguard"}},CHECK_TIMEOUT_MS);
    if(!response.ok){ await response.body?.cancel().catch(()=>{}); return{mode:null,error:`HTTP ${response.status}`}; }
    const text=await readPrefix(response,4_000);
    const mode=text.match(/^mode:\s*(\S+)/im)?.[1]?.toLowerCase()??null;
    return{mode};
  } catch(err){ return{mode:null,error:err?.message||"fetch failed"}; }
}

async function checkSite(env={},retry=true) {
  const expect=String(env.SITE_EXPECT??"");
  const attempt=async()=>{
    const started=Date.now();
    try {
      const response=await fetchWithTimeout(SITE_URL,{method:"GET",redirect:"follow",headers:{"user-agent":"Mozilla/5.0 (compatible; DomainGuard-monitor)"}},CHECK_TIMEOUT_MS);
      if(response.headers.get("cf-mitigated")==="challenge"){ await response.body?.cancel().catch(()=>{}); return{ok:true,detail:"reachable (CF challenge)",ms:Date.now()-started}; }
      if(!response.ok){ await response.body?.cancel().catch(()=>{}); return{ok:false,detail:`HTTP ${response.status}`}; }
      if(expect) {
        const page=await readPrefix(response,SITE_EXPECT_MAX_BYTES);
        if(!page.includes(expect)) return{ok:false,detail:`HTTP ${response.status}, missing expected content`};
      } else { await response.body?.cancel().catch(()=>{}); }
      let detail=`HTTP ${response.status}`;
      try {
        const finalUrl=new URL(response.url), finalHost=finalUrl.hostname.toLowerCase();
        if(finalHost&&finalHost!==DOMAIN) detail+=`, redirected to ${finalHost}`;
        if(finalUrl.protocol!=="https:") return{ok:false,detail:`Redirected to non-HTTPS: ${response.url}`};
      } catch {}
      return{ok:true,detail,ms:Date.now()-started};
    } catch(err){ return{ok:false,detail:err?.message||"Request failed"}; }
  };
  const first=await attempt();
  if(first.ok||!retry||first.detail?.includes("abort")) return first;
  await sleep(SITE_RETRY_DELAY_MS);
  return attempt();
}

// -- GitHub Pages --------------------------------------------------------------
const githubEnabled = (env) => Boolean(env.GITHUB_TOKEN)&&/^[\w.-]+\/[\w.-]+$/.test(String(env.GITHUB_REPO??""));
const GH_FAILED  = new Set(["errored","failure","error"]);
const GH_RUNNING = new Set(["building","queued","in_progress","pending"]);

function githubRequest(env,path,init={}) {
  const headers={accept:"application/vnd.github+json",authorization:`Bearer ${env.GITHUB_TOKEN}`,"x-github-api-version":"2022-11-28","user-agent":"DomainGuard"};
  if(init.body) headers["content-type"]="application/json";
  return fetchWithTimeout(`${GH_API}${path}`,{...init,headers},CHECK_TIMEOUT_MS);
}

async function githubJson(env,path) {
  const response=await githubRequest(env,path);
  if(!response.ok){ await response.body?.cancel().catch(()=>{}); const e=new Error(`GitHub API HTTP ${response.status}`); e.status=response.status; throw e; }
  return response.json();
}

async function githubStatus(env,previous,nowMs) {
  const repo=env.GITHUB_REPO;
  const autoFix=String(env.AUTO_FIX??"true").toLowerCase()!=="false";
  let calls=0;
  try {
    calls++;
    const pages=await githubJson(env,`/repos/${repo}/pages`);
    const cert=pages.https_certificate??{};
    const expires=cert.expires_at?Date.parse(cert.expires_at):NaN;
    const summary={status:pages.status??null,buildType:pages.build_type??"legacy",https:Boolean(pages.https_enforced),cname:pages.cname?host(pages.cname):null,domainState:pages.protected_domain_state??null,certState:cert.state??null,certExpires:Number.isFinite(expires)?expires:null,build:null,lastRebuildAt:previous?.lastRebuildAt??null};
    try {
      if(summary.buildType==="workflow") {
        calls++;
        const deployments=await githubJson(env,`/repos/${repo}/deployments?environment=github-pages&per_page=1`);
        if(deployments[0]){ calls++; const statuses=await githubJson(env,`/repos/${repo}/deployments/${deployments[0].id}/statuses?per_page=1`); summary.build={state:statuses[0]?.state??"unknown",at:Date.parse(statuses[0]?.created_at??deployments[0].created_at)||null}; }
      } else {
        calls++; const build=await githubJson(env,`/repos/${repo}/pages/builds/latest`);
        summary.build={state:build.status??"unknown",at:Date.parse(build.updated_at??build.created_at)||null,error:build.error?.message?clip(String(build.error.message),200):null};
      }
    } catch(error){ if(error.status!==404) throw error; }
    const problems=[],notes=[];
    const state=summary.build?.state;
    if(!summary.cname) problems.push("No custom domain on Pages");
    else if(summary.cname!==DOMAIN) problems.push(`Pages domain is ${summary.cname}, expected ${DOMAIN}`);
    const certReady=["approved","issued","uploaded"].includes(summary.certState);
    if(!summary.https&&certReady) problems.push("HTTPS not enforced");
    if(!summary.https&&!certReady&&summary.certState) notes.push(`HTTPS pending: cert state "${summary.certState}"`);
    if(["errored","bad_authz","dns_changed","authorization_revoked"].includes(summary.certState)) problems.push(`Cert state: ${summary.certState}`);
    if(summary.domainState==="unverified"||pages.pending_domain_unverified_at) problems.push("Domain verification pending");
    if(GH_FAILED.has(state)) problems.push(`Latest deploy failed${summary.build.error?`: ${summary.build.error}`:""}`);
    else if(GH_RUNNING.has(state)&&summary.build.at&&nowMs-summary.build.at>30*60_000) problems.push(`Deploy "${state}" for ${durationText(nowMs-summary.build.at)}`);
    if(autoFix) {
      if(GH_FAILED.has(state)&&summary.buildType!=="workflow"&&nowMs-(summary.lastRebuildAt??0)>=GH_REBUILD_COOLDOWN_MS) {
        calls++; const r=await githubRequest(env,`/repos/${repo}/pages/builds`,{method:"POST"}); await r.body?.cancel().catch(()=>{});
        summary.lastRebuildAt=r.ok?nowMs:summary.lastRebuildAt;
        notes.push(r.ok?"Triggered Pages rebuild.": `Could not rebuild (HTTP ${r.status})`);
      }
      if(!summary.https&&summary.cname===DOMAIN&&certReady) {
        calls++; const r=await githubRequest(env,`/repos/${repo}/pages`,{method:"PUT",body:JSON.stringify({https_enforced:true})}); await r.body?.cancel().catch(()=>{});
        notes.push(r.ok?"Switched on enforced HTTPS.":`Could not enforce HTTPS (HTTP ${r.status})`);
        if(r.ok) summary.https=true;
      }
    }
    return{ok:problems.length===0,problems,notes,summary,calls};
  } catch(error){ return{error:{status:error.status??null,message:error.message||"failed"},calls}; }
}

function pagesResult(github) {
  if(github.error) {
    const{status,message}=github.error;
    if(status===404) return{ok:false,detail:"GitHub Pages site not found"};
    if(status===401||status===403) return{ok:false,detail:`GitHub rejected token (HTTP ${status})`};
    return skipped(`skipped: GitHub unreachable (${message})`);
  }
  if(!github.ok) return{ok:false,detail:github.problems.join("; ")};
  return{ok:true,detail:`deploy ${github.summary.build?.state??github.summary.status??"ok"}`};
}

// -- Security scan (synthetic) -------------------------------------------------
function cspQuality(csp) {
  const notes=[];
  const dir=(name)=>csp.match(new RegExp(`(?:^|;)\\s*${name}\\s+([^;]*)`, "i"))?.[1]??null;
  const scriptSrc=dir("script-src")??dir("default-src")??"";
  let fraction=1;
  if(!dir("default-src")&&!dir("script-src")){ fraction-=0.4; notes.push("no default-src or script-src"); }
  if(/'unsafe-inline'/i.test(scriptSrc)&&!/'nonce-|'sha(256|384|512)-|'strict-dynamic'/i.test(scriptSrc)){ fraction-=0.3; notes.push("'unsafe-inline' scripts"); }
  if(/'unsafe-eval'/i.test(scriptSrc)){ fraction-=0.2; notes.push("'unsafe-eval'"); }
  if(/(^|\s)(\*|https?:|data:)(\s|$)/i.test(scriptSrc)){ fraction-=0.2; notes.push("scripts from any host/scheme"); }
  const obj=dir("object-src")??dir("default-src");
  if(!obj||!/'none'/i.test(obj)){ fraction-=0.1; notes.push("object-src not 'none'"); }
  if(!dir("base-uri")){ fraction-=0.05; notes.push("missing base-uri"); }
  if(!dir("form-action")){ fraction-=0.05; notes.push("missing form-action"); }
  return{fraction:Math.max(0.2,fraction),notes};
}

const quotedAttr    = (tag,name)=>{ const m=tag?.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i")); return m?(m[1]??m[2]).replace(/&#39;|&apos;/g,"'").replace(/&quot;/g,'"').replace(/&amp;/g,"&"):null; };
const findMetaHttpEquiv=(html,key)=>html.match(new RegExp(`<meta\\b[^>]*\\bhttp-equiv\\s*=\\s*["']${key}["'][^>]*>`, "i"))?.[0];
const findMeta      = (html,key)=>html.match(new RegExp(`<meta\\b[^>]*\\b(?:name|property)\\s*=\\s*["']${key}["'][^>]*>`, "i"))?.[0];
const tagAttr       = (tag,name)=>tag?.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1];
const isThirdParty  = (url)=>{ if(!url||!/^(https?:)?\/\//i.test(url)) return false; try{ return new URL(url,SITE_URL).hostname!==DOMAIN; }catch{ return false; } };

// Headers that browsers ignore when set through <meta http-equiv>.
const IGNORED_META_HEADERS = {
  "x-frame-options":           "X-Frame-Options",
  "x-content-type-options":    "X-Content-Type-Options",
  "strict-transport-security": "Strict-Transport-Security",
  "permissions-policy":        "Permissions-Policy",
  "x-xss-protection":          "X-XSS-Protection",
};

// Files that must never be publicly readable. Probed only when the call budget allows.
const EXPOSURE_PROBES = [
  { path:"/.git/HEAD", label:"Git repository",  test:(t)=>/^ref:\s*refs\//m.test(t)||/^[0-9a-f]{40}\s*$/m.test(t) },
  { path:"/.env",      label:"Environment file", test:(t)=>!/<(?:!doctype|html)\b/i.test(t)&&/^\s*[A-Z][A-Z0-9_]+\s*=/m.test(t) },
  { path:"/.git/config",label:"Git config",      test:(t)=>/^\[core\]/m.test(t) },
];

function scanCsp(html) {
  const tag=findMetaHttpEquiv(html,"content-security-policy");
  const csp=tag?quotedAttr(tag,"content"):null;
  if(!csp) return{present:false,penalty:SECURITY_PENALTIES.missingCsp,notes:["no CSP (a <meta http-equiv> CSP works on GitHub Pages)"],
    issue:{key:"missingCsp",label:"No Content-Security-Policy",severity:"medium",detail:"add a <meta http-equiv=\"Content-Security-Policy\"> tag"}};
  const q=cspQuality(csp);
  const ignored=["frame-ancestors","report-uri","report-to","sandbox"].filter(d=>new RegExp(`(?:^|;)\\s*${d}\\b`,"i").test(csp));
  if(ignored.length) q.notes.push(`${ignored.join(", ")} ignored in a meta CSP`);
  const penalty=Math.round((1-q.fraction)*SECURITY_PENALTIES.weakCsp);
  return{present:true,penalty,notes:q.notes,
    issue:penalty>=SECURITY_PENALTIES.weakCsp/3?{key:"weakCsp",label:"Weak CSP",severity:"medium",detail:q.notes.slice(0,4).join(", ")}:null};
}

function scanHtmlRisks(html) {
  const issues=[];
  const mixedTags=[...html.matchAll(/<(script|img|iframe|link|source|video|audio|embed|object)\b[^>]*\b(?:src|href|data)\s*=\s*["']http:\/\/[^"']+["']/gi)]
    .filter(([tag,name])=>name.toLowerCase()!=="link"||/rel\s*=\s*["'][^"']*(stylesheet|icon|preload|manifest)/i.test(tag)).length;
  const mixedSrcset=(html.match(/\bsrcset\s*=\s*["'][^"']*http:\/\//gi)??[]).length;
  const mixedCss=(html.match(/url\(\s*["']?http:\/\//gi)??[]).length;
  const mixed=mixedTags+mixedSrcset+mixedCss;
  if(mixed) issues.push({key:"mixedContent",label:"Mixed content",severity:"high",detail:`${mixed} http:// subresource(s)`});
  if(/<form\b[^>]*action\s*=\s*["']http:\/\//i.test(html)) issues.push({key:"mixedContent",label:"Insecure form",severity:"high",detail:"form submits to http://"});

  const external=[...html.matchAll(/<(script|link)\b[^>]*>/gi)].map(([t])=>t).filter(t=>{
    const url=tagAttr(t,"src")??(/rel\s*=\s*["'](?:stylesheet|modulepreload)/i.test(t)?tagAttr(t,"href"):null);
    return isThirdParty(url);
  });
  const noSri=external.filter(t=>!/\bintegrity\s*=/i.test(t)&&!/fonts\.googleapis\.com/i.test(t));
  if(noSri.length) issues.push({key:"missingSri",label:"Subresource Integrity",severity:"medium",detail:`${noSri.length}/${external.length} third-party tags lack integrity=`});
  const sriNoCors=external.filter(t=>/\bintegrity\s*=/i.test(t)&&!/\bcrossorigin\b/i.test(t)).length;
  if(sriNoCors) issues.push({key:null,label:"SRI without crossorigin",severity:"low",detail:`${sriNoCors} tag(s) have integrity= but no crossorigin, so the check can fail`});

  const jsLinks=(html.match(/\bhref\s*=\s*["']\s*javascript:/gi)??[]).length;
  if(jsLinks) issues.push({key:"unsafeLinks",label:"javascript: links",severity:"medium",detail:`${jsLinks} href="javascript:..." link(s)`});

  const blank=[...html.matchAll(/<a\b[^>]*target\s*=\s*["']_blank["'][^>]*>/gi)].filter(([t])=>!/rel\s*=\s*["'][^"']*(noopener|noreferrer)/i.test(t));
  if(blank.length) issues.push({key:null,label:"Reverse tabnabbing",severity:"low",detail:`${blank.length} target=_blank without rel=noopener`});

  const iframes=[...html.matchAll(/<iframe\b[^>]*>/gi)].map(([t])=>t).filter(t=>isThirdParty(tagAttr(t,"src")));
  const unsandboxed=iframes.filter(t=>!/\bsandbox\b/i.test(t)).length;
  if(unsandboxed) issues.push({key:null,label:"Unsandboxed iframe",severity:"low",detail:`${unsandboxed} third-party iframe(s) without sandbox=`});

  const handlers=(html.match(/<[a-z][a-z0-9-]*\s[^>]*?\bon[a-z]{3,20}\s*=\s*["']/gi)??[]).length;
  if(handlers) issues.push({key:null,label:"Inline event handlers",severity:"low",detail:`${handlers} element(s) with on*= attributes (block a strict CSP)`});

  const inline=[...html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)].map(m=>m[1]);
  const risky=inline.filter(s=>/\beval\s*\(|\bnew\s+Function\s*\(|document\.write\s*\(|\.innerHTML\s*=|\bsetTimeout\s*\(\s*["'`]/.test(s)).length;
  if(risky) issues.push({key:null,label:"Risky inline script",severity:"low",detail:`${risky} inline script(s) use eval, new Function, document.write or innerHTML`});

  const secrets=html.match(/\b(?:AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|sk_live_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/g)??[];
  if(secrets.length) issues.push({key:"leakedSecret",label:"Secret in page",severity:"high",detail:`${secrets.length} token-like string(s) (${[...new Set(secrets.map(s=>s.slice(0,4)))].join(", ")}...) in the HTML`});

  const ignored=Object.entries(IGNORED_META_HEADERS).filter(([k])=>findMetaHttpEquiv(html,k)).map(([,l])=>l);
  if(ignored.length) issues.push({key:null,label:"Ignored meta headers",severity:"low",detail:`${ignored.join(", ")} in <meta http-equiv> have no effect`});
  return issues;
}

function scanResponseRisks(headers) {
  const issues=[];
  const powered=headers.get("x-powered-by");
  if(powered) issues.push({key:null,label:"Version disclosure",severity:"low",detail:`X-Powered-By: ${powered.slice(0,60)}`});
  const server=headers.get("server")??"";
  if(/\d+\.\d+/.test(server)) issues.push({key:null,label:"Version disclosure",severity:"low",detail:`Server: ${server.slice(0,60)}`});
  const cookies=typeof headers.getSetCookie==="function"?headers.getSetCookie():[headers.get("set-cookie")].filter(Boolean);
  const weak=cookies.filter(c=>!/;\s*secure/i.test(c)||!/;\s*samesite=/i.test(c));
  if(weak.length) issues.push({key:"insecureCookie",label:"Cookie flags",severity:"medium",detail:`${weak.length} cookie(s) missing Secure or SameSite`});
  if(headers.get("access-control-allow-origin")==="*"&&/true/i.test(headers.get("access-control-allow-credentials")??""))
    issues.push({key:null,label:"CORS",severity:"high",detail:"ACAO * with Allow-Credentials"});
  return issues;
}

async function probeExposure(allowance) {
  const probes=EXPOSURE_PROBES.slice(0,Math.max(0,allowance));
  const results=await Promise.all(probes.map(async(p)=>{
    const{response,error}=await safeFetch(new URL(p.path,SITE_URL).href,{redirect:"manual",headers:{"user-agent":SECURITY_UA}},SYNTH_TIMEOUT_MS);
    if(error) return{path:p.path,checked:false};
    if(response.status!==200){ await response.body?.cancel().catch(()=>{}); return{path:p.path,checked:true}; }
    const text=await readPrefix(response,4_000).catch(()=>"");
    return{path:p.path,checked:true,issue:p.test(text)?{key:"exposedFile",label:"Exposed file",severity:"high",detail:`${p.path} is publicly readable (${p.label})`}:null};
  }));
  return{calls:probes.length,checked:results.filter(r=>r.checked).map(r=>r.path),issues:results.map(r=>r.issue).filter(Boolean)};
}

async function fetchHome() {
  const start=Date.now();
  const{response,error}=await safeFetch(SITE_URL,{redirect:"follow",headers:{"user-agent":SYNTH_UA}},SYNTH_TIMEOUT_MS);
  const ms=Date.now()-start;
  if(error) return{ok:false,ms,error:error.message||"request failed"};
  if(!response.ok){ await response.body?.cancel().catch(()=>{}); return{ok:false,ms,status:response.status,error:`HTTP ${response.status}`}; }
  const html=await readPrefix(response,SYNTH_BODY_BYTES).catch(()=>"");
  return{ok:true,ms,status:response.status,url:response.url||SITE_URL,headers:response.headers,contentType:response.headers.get("content-type")??"",html};
}

const gradeOf = (score) => score>=90?"A+":score>=80?"A":score>=70?"B":score>=60?"C":score>=50?"D":"F";

async function runSecurityScan(home,synthHttpsOk,allowance=0) {
  if(!home?.ok) return{ok:false,score:0,grade:"F",ms:home?.ms??0,calls:0,detail:home?.error||"homepage unavailable",cspPresent:false,cspNotes:[],issues:[],exposureChecked:[]};
  const csp=scanCsp(home.html);
  const exposure=await probeExposure(allowance);
  const issues=[...exposure.issues,...scanHtmlRisks(home.html),...scanResponseRisks(home.headers)];
  if(csp.issue) issues.push(csp.issue);
  if(!synthHttpsOk) issues.push({key:"noHttpsRedirect",label:"No HTTPS redirect",severity:"high",detail:"plain HTTP served"});
  let penalty=csp.penalty; const applied=new Set(["missingCsp","weakCsp"]);
  for(const issue of issues) { if(issue.key&&!applied.has(issue.key)){ penalty+=SECURITY_PENALTIES[issue.key]??0; applied.add(issue.key); } }
  const score=Math.max(0,Math.min(100,100-penalty));
  let grade=gradeOf(score);
  const highCount=issues.filter(i=>i.severity==="high").length;
  if(highCount&&["A+","A","B"].includes(grade)) grade="C";
  const order={high:0,medium:1,low:2,info:3};
  issues.sort((a,b)=>order[a.severity]-order[b.severity]);
  return{ok:score>=70&&highCount===0,score,grade,ms:home.ms,penalty,calls:exposure.calls,cspPresent:csp.present,cspNotes:csp.notes,issues,exposureChecked:exposure.checked,
    detail:`Grade ${grade} (${score}/100) - ${issues.length?`${issues.length} finding(s)`:"no findings"}`};
}

// -- Synthetic tests -----------------------------------------------------------
// Each result: ok=false -> fail, ok+warn -> warn, ok+skip -> skip, ok -> pass.
const synthState = (r) => !r.ok?"fail":r.skip?"skip":r.warn?"warn":"pass";

function homepageTest(home) {
  const r={id:"homepage",label:"Homepage loads"};
  if(!home.ok) return{...r,ok:false,ms:home.ms,detail:home.error};
  const finalHost=new URL(home.url).hostname;
  if(finalHost!==DOMAIN) return{...r,ok:false,ms:home.ms,detail:`redirected off-domain to ${finalHost}`};
  if(!/html/i.test(home.contentType)) return{...r,ok:true,warn:true,ms:home.ms,detail:`served as ${home.contentType||"unknown type"}`};
  const title=home.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g," ").trim();
  if(!title) return{...r,ok:true,warn:true,ms:home.ms,detail:"no <title>"};
  if(home.ms>SYNTH_SLOW_MS) return{...r,ok:true,warn:true,ms:home.ms,detail:`slow: ${home.ms}ms | "${title.slice(0,40)}"`};
  return{...r,ok:true,ms:home.ms,detail:`${home.ms}ms | "${title.slice(0,50)}"`};
}

async function synthGet(path,init={}) {
  const start=Date.now();
  const{response,error}=await safeFetch(new URL(path,SITE_URL).href,{redirect:"follow",headers:{"user-agent":SYNTH_UA},...init},SYNTH_TIMEOUT_MS);
  return{response,error,ms:Date.now()-start};
}
const isHtmlType = (response) => /html/i.test(response.headers.get("content-type")??"");

const SYNTH_TESTS = [
  { id:"https_only", label:"HTTP->HTTPS redirect", async run() {
    const start=Date.now();
    const{response,error}=await safeFetch(`http://${DOMAIN}/`,{method:"HEAD",redirect:"manual",headers:{"user-agent":SYNTH_UA}},SYNTH_TIMEOUT_MS);
    const ms=Date.now()-start;
    if(error) return{ok:false,ms,detail:error.message||"request failed"};
    await response.body?.cancel().catch(()=>{});
    let target=null; try{ target=new URL(response.headers.get("location")??"",`http://${DOMAIN}/`); }catch{}
    const isRedirect=response.status>=300&&response.status<400;
    if(!isRedirect||target?.protocol!=="https:") return{ok:false,ms,detail:`HTTP ${response.status}, no HTTPS redirect`};
    if(target.hostname!==DOMAIN) return{ok:true,warn:true,ms,detail:`redirects to ${target.hostname}`};
    if(![301,308].includes(response.status)) return{ok:true,warn:true,ms,detail:`temporary redirect (${response.status})`};
    return{ok:true,ms,detail:`${response.status} -> ${target.origin}`};
  }},
  { id:"not_found", label:"Missing pages return 404", async run() {
    const{response,error,ms}=await synthGet(`/__domainguard-${crypto.randomUUID().slice(0,8)}`);
    if(error) return{ok:false,ms,detail:error.message||"request failed"};
    await response.body?.cancel().catch(()=>{});
    if(response.status===404) return{ok:true,ms,detail:"404"};
    if(response.status===200) return{ok:true,warn:true,ms,detail:"soft 404 (returns 200)"};
    if(response.status>=500) return{ok:false,ms,detail:`HTTP ${response.status}`};
    return{ok:true,warn:true,ms,detail:`HTTP ${response.status}`};
  }},
  { id:"security_txt", label:"security.txt", async run(nowMs) {
    const{response,error,ms}=await synthGet("/.well-known/security.txt");
    if(error) return{ok:false,ms,detail:error.message||"request failed"};
    if(response.status!==200||isHtmlType(response)){ await response.body?.cancel().catch(()=>{}); return{ok:true,warn:true,ms,detail:response.status===200?"served as HTML (not published)":`not published (HTTP ${response.status})`}; }
    const text=await readPrefix(response,8_000);
    if(!/^contact:\s*\S+/im.test(text)) return{ok:true,warn:true,ms,detail:"no Contact: field"};
    const expires=text.match(/^expires:\s*(\S+)/im)?.[1];
    if(!expires) return{ok:true,warn:true,ms,detail:"no Expires: field (required by RFC 9116)"};
    const at=Date.parse(expires);
    if(!Number.isFinite(at)) return{ok:true,warn:true,ms,detail:"Expires: is not a valid date"};
    if(at<nowMs) return{ok:false,ms,detail:`expired ${new Date(at).toISOString().slice(0,10)}`};
    if(at-nowMs<30*DAY_MS) return{ok:true,warn:true,ms,detail:`expires ${new Date(at).toISOString().slice(0,10)}`};
    return{ok:true,ms,detail:`valid until ${new Date(at).toISOString().slice(0,10)}`};
  }},
  { id:"robots", label:"robots.txt", async run() {
    const{response,error,ms}=await synthGet("/robots.txt");
    if(error) return{ok:false,ms,detail:error.message||"request failed"};
    if(response.status!==200||isHtmlType(response)){ await response.body?.cancel().catch(()=>{}); return{ok:true,warn:true,ms,detail:response.status===200?"served as HTML":`missing (HTTP ${response.status})`}; }
    const text=await readPrefix(response,20_000);
    if(robotsBlocksAll(text)) return{ok:false,ms,detail:"blocks the whole site"};
    const sitemap=/^sitemap:\s*\S+/im.test(text);
    return{ok:true,ms,detail:sitemap?"ok, lists a sitemap":"ok"};
  }},
  { id:"sitemap", label:"sitemap.xml", async run() {
    const{response,error,ms}=await synthGet("/sitemap.xml");
    if(error) return{ok:false,ms,detail:error.message||"request failed"};
    if(response.status!==200){ await response.body?.cancel().catch(()=>{}); return{ok:true,warn:true,ms,detail:`missing (HTTP ${response.status})`}; }
    const text=await readPrefix(response,64_000);
    if(!/<(?:urlset|sitemapindex)\b/i.test(text)) return{ok:true,warn:true,ms,detail:"not a valid sitemap"};
    const urls=(text.match(/<loc>/gi)??[]).length;
    const offDomain=[...text.matchAll(/<loc>\s*([^<\s]+)/gi)].filter(([,u])=>{ try{ return new URL(u).hostname!==DOMAIN; }catch{ return true; } }).length;
    if(offDomain) return{ok:true,warn:true,ms,detail:`${urls} URL(s), ${offDomain} off-domain`};
    return{ok:true,ms,detail:`${urls} URL(s)`};
  }},
  { id:"www", label:"www subdomain", needsDns:true, async run(nowMs,records) {
    const name=`www.${DOMAIN}`, rec=records?.get(name);
    if(rec&&(rec.values.A?.length??0)+(rec.values.AAAA?.length??0)+(rec.values.CNAME?.length??0)===0)
      return{ok:true,skip:true,ms:0,detail:"no DNS record"};
    const start=Date.now();
    const{response,error}=await safeFetch(`https://${name}/`,{method:"HEAD",redirect:"manual",headers:{"user-agent":SYNTH_UA}},SYNTH_TIMEOUT_MS);
    const ms=Date.now()-start;
    if(error) return rec?{ok:true,warn:true,ms,detail:`has DNS but unreachable: ${error.message||"failed"}`}:{ok:true,skip:true,ms,detail:"not reachable"};
    await response.body?.cancel().catch(()=>{});
    const loc=response.headers.get("location")??"";
    if(response.status>=300&&response.status<400) return loc.startsWith(`https://${DOMAIN}`)?{ok:true,ms,detail:`redirects to apex (${response.status})`}:{ok:true,warn:true,ms,detail:`redirects to ${loc.slice(0,60)}`};
    if(response.ok) return{ok:true,warn:true,ms,detail:"serves content without redirecting to apex"};
    return{ok:true,warn:true,ms,detail:`HTTP ${response.status}`};
  }},
];

async function runSyntheticTests(home,allowance,{nowMs=Date.now(),records=null}={}) {
  const budget=Math.max(1,allowance);
  const runnable=SYNTH_TESTS.slice(0,budget);
  const ran=await Promise.all(runnable.map(async(t)=>{
    const start=Date.now();
    try{ return{id:t.id,label:t.label,...(await t.run(nowMs,records))}; }
    catch(err){ return{id:t.id,label:t.label,ok:false,ms:Date.now()-start,detail:err?.message||"failed"}; }
  }));
  const skippedTests=SYNTH_TESTS.slice(runnable.length).map(t=>({id:t.id,label:t.label,ok:true,skip:true,ms:0,detail:"skipped: call budget"}));
  return{results:[homepageTest(home),...ran,...skippedTests],calls:runnable.length};
}

function buildSecurityEmbed(security,synth) {
  const counts={pass:0,warn:0,fail:0,skip:0};
  for(const r of synth.results) counts[synthState(r)]++;
  const fields=[
    {name:"Grade",value:`${security.grade} (${security.score}/100)`,inline:true},
    {name:"Synthetic tests",value:`${counts.pass} pass | ${counts.warn} warn | ${counts.fail} fail | ${counts.skip} skip`,inline:true},
    {name:"Homepage time",value:`${security.ms}ms`,inline:true},
  ];
  if(!security.issues.some(i=>i.key==="weakCsp"||i.key==="missingCsp")) fields.push({name:"CSP (meta tag)",value:security.cspNotes.length?security.cspNotes.join(", ").slice(0,500):"strong"});
  if(security.issues.length) fields.push({name:`Findings (${security.issues.length})`,value:security.issues.map(i=>`- **[${i.severity}]** ${i.label}: ${i.detail}`).join("\n").slice(0,FIELD_LIMIT)});
  fields.push({name:"Exposed files",inline:true,value:security.issues.some(i=>i.key==="exposedFile")?"see findings":security.exposureChecked.length?`none (${security.exposureChecked.join(", ")})`:"not checked (call budget)"});
  fields.push({name:"Test results",value:synth.results.map(r=>`${synthState(r)}: ${r.label} - ${r.detail}`).join("\n").slice(0,FIELD_LIMIT)});
  const failing=!security.ok||counts.fail>0;
  return embed({title:`Security scan - ${failing?"Issues found":"All good"}`,color:!failing?COLORS.recovered:security.score>=60&&counts.fail===0?COLORS.warning:COLORS.down,fields});
}

// -- Audit ---------------------------------------------------------------------
const ASSET_EXT=/\.(?:js|css|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|otf|eot|map|json|xml|txt)(?:\?|$)/i;

function robotsBlocksAll(text) {
  let inStarGroup=false,lastWasAgent=false,blocked=false;
  for(const line of text.split(/\r?\n/)) {
    const[rawKey,...rest]=line.split("#")[0].split(":");
    const key=rawKey.trim().toLowerCase(), value=rest.join(":").trim();
    if(key==="user-agent"){ if(!lastWasAgent) inStarGroup=false; if(value==="*") inStarGroup=true; lastWasAgent=true; continue; }
    lastWasAgent=false;
    if(inStarGroup&&key==="disallow"&&value==="/") blocked=true;
  }
  return blocked;
}

function internalLinks(html) {
  const found=new Set();
  const pattern=/<a\b[^>]*?\bhref\s*=\s*["']([^"'#\s]+)["']/gi;
  for(const match of html.matchAll(pattern)) {
    const raw=match[1];
    if(/^(?:mailto|tel|javascript|data|sms):/i.test(raw)) continue;
    let url; try{ url=new URL(raw,SITE_URL); }catch{ continue; }
    if(url.hostname.toLowerCase()!==DOMAIN) continue;
    if(url.pathname==="/"&&!url.search) continue;
    if(ASSET_EXT.test(url.pathname)) continue;
    found.add(url.pathname+url.search);
  }
  return[...found];
}

function analyzeHtml(html) {
  const errors=[],warnings=[],info=[];
  const title=html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g," ").trim()??"";
  if(!title) errors.push("No <title> element");
  else if(title.length<10||title.length>70) warnings.push(`Title ${title.length} chars (10-70 ideal)`);
  if(/noindex/i.test(tagAttr(findMeta(html,"robots"),"content")??"")) errors.push("Page set to noindex");
  if(!tagAttr(findMeta(html,"description"),"content")) warnings.push("No meta description");
  if(!findMeta(html,"viewport")) warnings.push("No viewport meta");
  if(!/<html\b[^>]*\blang\s*=/i.test(html)) warnings.push("<html> has no lang attribute");
  const headings=(html.match(/<h1\b/gi)??[]).length;
  if(headings===0) warnings.push("No <h1>");
  else if(headings>1) info.push(`${headings} <h1> headings`);
  if(!/<link\b[^>]*\brel\s*=\s*["']canonical["']/i.test(html)) info.push("No canonical link");
  const hasOg=Boolean(findMeta(html,"og:title")), hasTwitter=Boolean(findMeta(html,"twitter:card"));
  if(!hasOg&&!hasTwitter) info.push("No OG/Twitter Card tags");
  const hasFavicon=/<link\b[^>]*\brel\s*=\s*["'](?:shortcut\s+)?icon["']/i.test(html)||/<link\b[^>]*type\s*=\s*["']image\/svg\+xml["'][^>]*rel\s*=\s*["']icon["']/i.test(html)||/<link\b[^>]*rel\s*=\s*["']icon["'][^>]*type\s*=\s*["']image\/svg\+xml["']/i.test(html);
  if(!hasFavicon) info.push("No favicon link");
  const noAlt=(html.match(/<img\b[^>]*>/gi)??[]).filter(t=>!/\balt\s*=/i.test(t)).length;
  if(noAlt>0) info.push(`${noAlt} image(s) without alt`);
  return{errors,warnings,info};
}

async function runAudit(nowMs,allowance) {
  let calls=0;
  const probe=(url,init={})=>{ calls++; return fetchWithTimeout(url,{headers:{"user-agent":"DomainGuard-audit"},...init},CHECK_TIMEOUT_MS); };
  const finish=(errors,warnings,info,extra={})=>({at:nowMs,calls,score:Math.max(0,100-20*errors.length-5*warnings.length),errors:errors.slice(0,10).map(t=>clip(t,200)),warnings:warnings.slice(0,10).map(t=>clip(t,200)),info:info.slice(0,10).map(t=>clip(t,200)),...extra});
  const errors=[],warnings=[],info=[];
  const response=await probe(SITE_URL,{redirect:"follow"});
  if(!response.ok){ await response.body?.cancel().catch(()=>{}); return finish([`Home returned HTTP ${response.status}`],[],[]); }
  const html=await readPrefix(response,AUDIT_PAGE_BYTES);
  if(!/html/i.test(response.headers.get("content-type")??"")) errors.push("Home not served as HTML");
  const analysis=analyzeHtml(html);
  errors.push(...analysis.errors); warnings.push(...analysis.warnings); info.push(...analysis.info);
  if(calls<allowance) {
    try {
      const r=await probe(`https://www.${DOMAIN}/`,{redirect:"manual"});
      await r.body?.cancel().catch(()=>{});
      const loc=r.headers.get("location")??"";
      if(!r.ok&&r.status>=400) warnings.push(`www.${DOMAIN} unreachable (${r.status})`);
      else if(r.status>=300&&r.status<400&&!loc.startsWith(SITE_URL)&&!loc.startsWith(`https://${DOMAIN}`)) info.push(`www.${DOMAIN} redirects away from apex`);
    } catch { info.push(`Could not reach www.${DOMAIN}`); }
  }
  for(const[path,label]of[["/robots.txt","robots.txt"],["/sitemap.xml","sitemap.xml"]]) {
    if(calls>=allowance) break;
    try {
      const file=await probe(new URL(path,SITE_URL).href,{redirect:"follow"});
      if(file.status===200&&path==="/robots.txt") { if(robotsBlocksAll(await readPrefix(file,20_000))) errors.push("robots.txt blocks whole site"); }
      else { await file.body?.cancel().catch(()=>{}); }
      if(file.status!==200) info.push(`No ${label} (HTTP ${file.status})`);
    } catch { info.push(`Could not fetch ${label}`); }
  }
  const links=internalLinks(html);
  const toCheck=links.slice(0,Math.max(0,Math.min(AUDIT_MAX_LINKS,Math.floor((allowance-calls)/2))));
  const broken=[];
  await Promise.all(toCheck.map(async path=>{
    let problem="unreachable";
    for(const method of["HEAD","GET"]) {
      try { const r=await probe(new URL(path,SITE_URL).href,{method,redirect:"follow"}); await r.body?.cancel().catch(()=>{}); if(r.status<400){ problem=null; break; } problem=`HTTP ${r.status}`; } catch { problem="unreachable"; }
    }
    if(problem) broken.push(`${path} (${problem})`);
  }));
  if(broken.length>0) errors.push(`Broken link(s): ${broken.slice(0,5).join(", ")}`);
  return finish(errors,warnings,info,{linksChecked:toCheck.length,linksTotal:links.length});
}

const auditResult = (audit,ran) => ({ok:audit.errors.length===0,detail:audit.errors.length>0?clip(audit.errors.slice(0,2).join("; "),400):`score ${audit.score}`,carried:!ran});

// -- Stats ---------------------------------------------------------------------
const median     = (values) => { if(!values.length) return null; const s=[...values].sort((a,b)=>a-b), mid=s.length>>1; return s.length%2?s[mid]:Math.round((s[mid-1]+s[mid])/2); };
const percentile = (values,p) => { if(!values.length) return null; const s=[...values].sort((a,b)=>a-b); return s[Math.min(s.length-1,Math.ceil(p*s.length)-1)]; };
const durationText=(ms)=>{ const m=Math.round(ms/60_000); if(m<60) return`${m} min`; const h=m/60; return h<48?`${h.toFixed(1)} h`:`${(h/24).toFixed(1)} days`; };

function addPerfSample(perf,nowMs,site) {
  const sample=[Math.floor(nowMs/60_000),site.ok?Math.max(1,site.ms??1):-1];
  const cutoff=nowMs-PERF_KEEP_HOURS*60*60*1_000;
  const trimmed=(perf??[]).filter(s=>s[0]*60_000>=cutoff);
  trimmed.push(sample);
  return trimmed;
}

function uptimeOf(incidents,windowMs,nowMs,startedAt) {
  const from=Math.max(nowMs-windowMs,startedAt??0), span=nowMs-from;
  if(span<=0) return null;
  let down=0;
  for(const item of incidents) {
    const start=Math.max(item.s,from), end=Math.min(item.e??nowMs,nowMs);
    if(end>start) down+=end-start;
  }
  return Math.max(0,100*(1-down/span));
}

function mttrOf(incidents) {
  const resolved=incidents.filter(i=>i.e!==undefined);
  if(!resolved.length) return null;
  return Math.round(resolved.reduce((s,i)=>s+(i.e-i.s),0)/resolved.length);
}

async function readIncidents(kv) {
  try{ return(await kv.get(INCIDENTS_KEY,"json"))??[]; }
  catch(err){ console.error("Incident read failed:",err); return null; }
}

function applyIncident(list,event,prev,next,nowMs) {
  const out=list.map(i=>({...i}));
  if(event==="down"){ out.push({s:next.since??nowMs}); }
  else {
    const open=[...out].reverse().find(i=>i.e===undefined);
    if(open) open.e=nowMs; else out.push({s:prev.since??nowMs,e:nowMs});
  }
  return out.slice(-INCIDENTS_KEEP);
}

async function recordIncident(kv,event,prev,next,nowMs) {
  if(!kv||(event!=="down"&&event!=="recovered")) return;
  const list=await readIncidents(kv);
  if(list===null) return;
  try{ await kv.put(INCIDENTS_KEY,JSON.stringify(applyIncident(list,event,prev,next,nowMs))); }
  catch(err){ console.error("Incident write failed:",err); }
}

function buildInsights(state,incidents,nowMs) {
  const samples=(state.perf??[]).filter(s=>s[0]*60_000>=nowMs-7*DAY_MS&&s[1]>0).map(s=>s[1]);
  const ghAt=state.gh?.certExpires??null;
  const ctAt=state.ct?.notAfter&&state.ct.notAfter>nowMs?state.ct.notAfter:null;
  return{
    uptime:{d1:uptimeOf(incidents,DAY_MS,nowMs,state.startedAt),d7:uptimeOf(incidents,7*DAY_MS,nowMs,state.startedAt),d30:uptimeOf(incidents,30*DAY_MS,nowMs,state.startedAt)},
    latency:samples.length?{median:median(samples),p95:percentile(samples,0.95),p99:percentile(samples,0.99),n:samples.length}:null,
    certDays:ghAt??ctAt?Math.floor(((ghAt??ctAt)-nowMs)/DAY_MS):null,
    certSource:ghAt?"GitHub":ctAt?"CT logs":null,
    github:state.gh??null,
    audit:state.audit??null,
    mttr:mttrOf(incidents.filter(i=>(i.e??nowMs)>=nowMs-30*DAY_MS)),
    incidents:incidents.filter(i=>(i.e??nowMs)>=nowMs-30*DAY_MS),
  };
}

// -- State & checks machinery --------------------------------------------------
const EMPTY_CHECK_STATE={fails:0,since:null,alertedAt:null};

function evaluateCheck(prev,result,nowMs,threshold,remMs=DEFAULT_REMINDER_INTERVAL_MS,severity="warning") {
  if(result.skipped||result.carried) return{next:prev,event:null};
  if(result.ok) return{next:EMPTY_CHECK_STATE,event:prev.alertedAt===null?null:"recovered"};
  const fails=Math.min(prev.fails+1,threshold), since=prev.since??nowMs;
  if(fails<threshold) return{next:{fails,since,alertedAt:prev.alertedAt},event:null};
  if(prev.alertedAt===null) return{next:{fails,since,alertedAt:nowMs},event:"down"};
  const cooldown=SEVERITY_COOLDOWN[severity]??remMs;
  const effectiveRem=severity==="critical"?remMs:Math.max(remMs,cooldown);
  if(nowMs-prev.alertedAt>=effectiveRem) return{next:{fails,since,alertedAt:nowMs},event:"reminder"};
  return{next:{fails,since,alertedAt:prev.alertedAt},event:null};
}

async function loadState(kv) {
  const empty={checks:{},lastHeartbeatAt:null};
  if(!kv) return{stateful:false,firstRun:false,state:empty};
  try {
    const saved=await kv.get(STATE_KEY,"json");
    return{stateful:true,firstRun:saved===null,state:saved??empty};
  } catch(err){ console.error("KV read failed:",err); return{stateful:false,firstRun:false,state:empty}; }
}

// -- Embed builders ------------------------------------------------------------
function buildEventEmbed({check,result,prev,next,event}) {
  if(event==="recovered") return embed({title:`Recovered: ${check.label}`,color:COLORS.recovered,fields:[{name:"Was failing since",value:prev.since?relativeTime(prev.since):"unknown"}]});
  const advisory=Boolean(check.advisory), severity=check.severity??(advisory?"advisory":"warning");
  const verb=event==="reminder"?"Still failing":advisory?"Advisory":"Check failing";
  return embed({
    title:`${verb}: ${check.label}`,
    color:event==="reminder"?COLORS.reminder:severity==="critical"?COLORS.critical:advisory?COLORS.advisory:COLORS.warning,
    fields:[
      {name:"Reason",        value:result.detail??"Unknown"},
      {name:"Failing since", value:relativeTime(next.since),inline:true},
      {name:"Severity",      value:severity,                  inline:true},
    ],
  });
}

function buildDigestEmbed(events) {
  if(events.length===1) return buildEventEmbed(events[0]);
  const seen=new Set();
  const lines=events.filter(({result})=>{ const k=result.detail??""; if(seen.has(k)) return false; seen.add(k); return true; })
    .map(({check,result,event})=>`${event==="reminder"?"[REM]":check.advisory?"[WARN]":"[ALERT]"} **${check.label}**: ${clip(result.detail??"failing",120)}`);
  return embed({title:`${events.length} checks failing`,color:COLORS.down,fields:[{name:"Checks",value:lines.join("\n")}]});
}

function describeResult(result) {
  if(result.skipped) return`skip: ${result.detail}`;
  if(!result.ok) return`fail: ${result.detail??"Failing"}`;
  const parts=[result.detail,result.ms!=null?`${result.ms} ms`:null].filter(Boolean);
  return`ok${parts.length>0?` (${parts.join(", ")})`:""}`; 
}

function insightFields(ins,nowMs) {
  const fields=[{name:"Uptime",value:`24h ${pct(ins.uptime.d1)} / 7d ${pct(ins.uptime.d7)} / 30d ${pct(ins.uptime.d30)}`,inline:true}];
  if(ins.latency) fields.push({name:"Response time (7d)",value:`median ${ins.latency.median}ms / p95 ${ins.latency.p95}ms (${ins.latency.n} samples)`,inline:true});
  if(ins.certDays!=null) fields.push({name:"Certificate",value:`${ins.certDays} days (${ins.certSource})`,inline:true});
  if(ins.github) fields.push({name:"GitHub Pages",value:`${ins.github.build?.state??ins.github.status??"ok"} - HTTPS ${ins.github.https?"enforced":"NOT enforced"}`,inline:true});
  if(ins.audit) fields.push({name:"Site audit",value:`score ${ins.audit.score}: ${ins.audit.errors.length} err, ${ins.audit.warnings.length} warn`,inline:true});
  const downtime=ins.incidents.reduce((s,i)=>s+Math.max(0,(i.e??nowMs)-i.s),0);
  const mttrStr=ins.mttr!=null?` / MTTR ${durationText(ins.mttr)}`:"";
  fields.push({name:"Incidents (30d)",value:ins.incidents.length?`${ins.incidents.length} / ${durationText(downtime)} down${mttrStr}`:"none",inline:true});
  return fields;
}

function buildHeartbeatEmbed({title,evaluated,discovery,resolver,insights,nowMs,inMaintenance}) {
  const fields=evaluated.map(({check,result})=>({name:check.label,value:describeResult(result),inline:true}));
  if(inMaintenance) fields.push({name:"Maintenance mode",value:"down/reminder alerts silenced",inline:true});
  const mailRecord=discovery.records.get(MAIL_DOMAIN);
  if(mailRecord) {
    const mx=mailRecord.values.MX??[], txt=mailRecord.values.TXT??[];
    fields.push({name:"Mail domain",value:[mx.length?`${mx.length} MX`:"no MX",txt.some(isSpf)?"SPF ok":"no SPF"].join(", "),inline:true});
  }
  if(insights) fields.push(...insightFields(insights,nowMs));
  const lines=buildInventoryLines(discovery.records);
  packLines(lines,900).forEach((value,index)=>{
    fields.push({name:index===0?`Records (${lines.length} names)`:"Records (cont.)",value});
  });
  if(discovery.skippedNames.length>0) fields.push({name:"Skipped (DNS budget)",value:`${discovery.skippedNames.map(shortName).join(", ")}\nSet PAID=true for a larger budget.`});
  fields.push({name:"DNS lookups",value:`${resolver.used()} / ${resolver.budget}`,inline:true});
  return embeds({title:`${title}`,color:COLORS.heartbeat,fields});
}

// -- CHECKS list ---------------------------------------------------------------
const auditEnabled        = (env) => String(env.AUDIT??"").toLowerCase()!=="off";
const contentWatchEnabled = (env) => String(env.CONTENT_WATCH??"").toLowerCase()==="true";
const fastSiteEnabled     = (env) => String(env.FAST_SITE_CHECK??"").toLowerCase()==="true";

const CHECKS=[
  {id:"site",    label:"Website (HTTPS)",         severity:"critical", run:(ctx)=>checkSite(ctx.env)},
  {id:"apex",    label:"Apex address records",    severity:"critical", run:checkApex},
  {id:"mx",      label:"MX records",             severity:"warning",  run:checkMx},
  {id:"spf",     label:"SPF",                    severity:"warning",  run:checkSpfRecord},
  {id:"dmarc",   label:"DMARC",                  severity:"warning",  run:checkDmarc},
  {id:"dkim",    label:"DKIM",                   severity:"advisory", advisory:true, run:checkDkim},
  {id:"caa",     label:"CAA records",            severity:"advisory", advisory:true, run:checkCaa},
  {id:"cname",   label:"CNAME targets",          severity:"warning",  run:checkCnames},
  {id:"takeover",label:"Subdomain takeover risk",severity:"critical", run:checkTakeover},
  {id:"cert",    label:"Certificate expiry",     severity:"critical", run:checkCert},
  {id:"certsoon",label:"Certificate warning",    severity:"warning",  derived:true,advisory:true},
  {id:"pages",   label:"GitHub Pages",           severity:"advisory", derived:true,advisory:true,enabled:githubEnabled},
  {id:"mtasts",  label:"MTA-STS policy",         severity:"advisory", derived:true,advisory:true},
  {id:"dnssec",  label:"DNSSEC",                 severity:"advisory", derived:true,advisory:true},
  {id:"latency", label:"Response-time trend",    severity:"advisory", derived:true,advisory:true},
  {id:"content", label:"Page content drift",     severity:"warning",  derived:true,advisory:true,enabled:contentWatchEnabled},
  {id:"audit",   label:"Site audit",             severity:"advisory", derived:true,reportOnly:true,enabled:auditEnabled},
  {id:"bimi",    label:"BIMI",                   severity:"advisory", derived:true,advisory:true},
  {id:"tlsa",    label:"TLSA / DANE",            severity:"advisory", derived:true,advisory:true},
  {id:"ipv6",    label:"IPv6",                   severity:"advisory", derived:true,advisory:true},
  {id:"tlsver",  label:"TLS enforcement",        severity:"warning",  derived:true},
];

async function runCheck(check,ctx) {
  try{ return await check.run(ctx); }
  catch(err){ return failure(err,"Check crashed"); }
}

function reportIntervalMs(env) {
  const days=Number(env.REPORT_EVERY_DAYS);
  return Number.isFinite(days)&&days>=1?days*DAY_MS:HEARTBEAT_INTERVAL_MS;
}
function failuresBeforeAlert(env) {
  const v=Math.floor(Number(env.FAILURES_BEFORE_ALERT));
  return Number.isFinite(v)&&v>=1?v:DEFAULT_FAILURES_BEFORE_ALERT;
}
function reminderIntervalMs(env) {
  const hours=Number(env.REMINDER_INTERVAL_HOURS);
  return Number.isFinite(hours)&&hours>=1?hours*3_600_000:DEFAULT_REMINDER_INTERVAL_MS;
}
function resolveBudgets(env) {
  const paid=String(env.PAID??"").toLowerCase()==="true"||typeof env.AI!=="undefined"||typeof env.ANALYTICS!=="undefined";
  const subCap=Number.isFinite(Number(env.SUBREQUEST_BUDGET))&&Number(env.SUBREQUEST_BUDGET)>0?Number(env.SUBREQUEST_BUDGET):paid?900:45;
  const dnsCap=Number.isFinite(Number(env.DNS_BUDGET))&&Number(env.DNS_BUDGET)>0?Number(env.DNS_BUDGET):Math.floor(subCap*0.6);
  return{subCap,dnsCap};
}

// -- Main monitor --------------------------------------------------------------
async function runMonitor(env,now,{forceReport=false}={}) {
  const nowMs=now.getTime();
  const{stateful,firstRun,state}=await loadState(env.STATE);
  const threshold=stateful?failuresBeforeAlert(env):1;
  const fastOwnsSite=stateful&&fastSiteEnabled(env);
  const{subCap:cap,dnsCap}=resolveBudgets(env);
  const remMs=reminderIntervalMs(env);

  let inMaintenance=false;
  if(stateful){ try{ inMaintenance=Boolean(await env.STATE.get(MAINTENANCE_KEY)); }catch{} }

  const resolver=createResolver(dnsCap);
  const ct=await refreshCt(stateful?state.ct:undefined,nowMs);
  const freshCt=Boolean(ct)&&ct.fetchedAt===nowMs;
  const discovery=await discover(resolver,buildSeedNames(env,state,ct),freshCt?ct.names:[]);
  if(freshCt) {
    const hasAddress=(record)=>["A","AAAA","CNAME"].some(type=>(record?.values[type]?.length??0)>0);
    ct.live=ct.names.filter(name=>hasAddress(discovery.records.get(name))||discovery.skippedNames.includes(name));
  }

  const github=githubEnabled(env)&&cap-resolver.used()-RESERVED_SUBREQUESTS>=5?await githubStatus(env,state.gh,nowMs):null;
  const ghCertAt=github?.summary?.certExpires??state.gh?.certExpires??null;
  const apexValues=discovery.records.get(DOMAIN)?.values??{};
  const directToGithub=[...(apexValues.A??[]),...(apexValues.AAAA??[])].some(addr=>GITHUB_PAGES_ADDRESS.test(addr));
  const certNotAfter=ghCertAt??ct?.notAfter??null;
  const certTrusted=certNotAfter!=null&&(Boolean(ghCertAt)||directToGithub);

  const ctx={env,resolver,records:discovery.records,skippedNames:discovery.skippedNames,ct,certNotAfter,certTrusted,nowMs,state};

  const coreChecks=CHECKS.filter(c=>!c.derived);
  const coreResults=await Promise.all(coreChecks.map(async c=>[c.id,await runCheck(c,ctx)]));
  const byId=new Map(coreResults);
  const site=byId.get("site");

  if(certTrusted) byId.set("certsoon",checkCertSoon(ctx));
  if(githubEnabled(env)) byId.set("pages",github?pagesResult(github):skipped("skipped: no outbound calls left"));
  byId.set("latency",checkLatencyTrend(state.perf??[],nowMs));

  let extraDerivedCalls=0;
  const spareOf=()=>cap-resolver.used()-RESERVED_SUBREQUESTS-(github?.calls??0)-extraDerivedCalls;

  {
    const basic=mtaStsBasicResult(ctx);
    if(basic._needsPolicyFetch&&spareOf()>=1) {
      const policy=await fetchMtaStsPolicy(); extraDerivedCalls++;
      const mode=policy.mode??"unknown";
      byId.set("mtasts",policy.error?{ok:false,detail:`TXT ok but policy fetch failed: ${policy.error}`}:{ok:mode==="enforce",detail:`mode=${mode}${mode!=="enforce"?" (use mode: enforce)":""}`});
    } else { byId.set("mtasts",basic); }
  }

  if(spareOf()>=2){ byId.set("dnssec",await checkDnssecDirect()); extraDerivedCalls+=2; }
  else { byId.set("dnssec",skipped("skipped: call budget full")); }

  if(spareOf()>=1){ byId.set("tlsver",await checkTlsVersion(ctx)); extraDerivedCalls++; }
  else { byId.set("tlsver",skipped("skipped: call budget full")); }

  if(spareOf()>=1){ byId.set("bimi",await checkBimi(ctx)); extraDerivedCalls++; }
  else { byId.set("bimi",skipped("skipped: call budget full")); }

  if(spareOf()>=1){ byId.set("tlsa",await checkTlsa(ctx)); extraDerivedCalls++; }
  else { byId.set("tlsa",skipped("skipped: call budget full")); }

  if(spareOf()>=1){ byId.set("ipv6",await checkIpv6(ctx)); extraDerivedCalls++; }
  else { byId.set("ipv6",skipped("skipped: call budget full")); }

  let audit=state.audit??null,auditRan=false,auditStarved=false;
  if(auditEnabled(env)&&site.ok&&(!audit||nowMs-audit.at>=AUDIT_INTERVAL_MS)) {
    if(spareOf()<AUDIT_MIN_CALLS) auditStarved=true;
    else { try{ audit=await runAudit(nowMs,spareOf()); auditRan=true; }catch(err){ console.error("Audit failed:",err); } }
  }
  if(auditEnabled(env)) byId.set("audit",audit?auditResult(audit,auditRan):skipped(auditStarved?"skipped: call budget":"skipped: awaiting first audit"));

  if(contentWatchEnabled(env)&&site.ok&&spareOf()>=1) {
    let storedHash=null,storedEtag=null;
    try{
      [storedHash,storedEtag]=await Promise.all([env.STATE?.get(CONTENT_HASH_KEY),env.STATE?.get(CONTENT_HASH_KEY+":etag")]);
    }catch{}
    const result=await checkContentDrift(storedHash,storedEtag);
    byId.set("content",result);
    const ttl={expirationTtl:90*24*60*60};
    try{
      if(result.newHash&&result.newHash!==storedHash) await env.STATE?.put(CONTENT_HASH_KEY,result.newHash,ttl);
      if(result.newEtag&&result.newEtag!==storedEtag) await env.STATE?.put(CONTENT_HASH_KEY+":etag",result.newEtag,ttl);
    }catch(err){ console.error("Content hash write failed:",err); }
  }

  const seenIds=new Set();
  const uniqueChecks=CHECKS.filter(c=>{ if(seenIds.has(c.id)) return false; seenIds.add(c.id); return true; });
  const evaluated=uniqueChecks.filter(check=>(!check.enabled||check.enabled(env))&&(!check.derived||byId.has(check.id))).map(check=>{
    const result=byId.get(check.id)??skipped("skipped");
    const prev=state.checks[check.id]??EMPTY_CHECK_STATE;
    if((fastOwnsSite&&check.id==="site")||check.reportOnly) return{check,result,prev,next:prev,event:null};
    return{check,result,prev,...evaluateCheck(prev,result,nowMs,threshold,remMs,check.severity??"warning")};
  });

  const drift=stateful?evaluateDrift(state,snapshotOf(discovery.records),threshold,parseIgnore(env)):{baselining:false,records:undefined,pending:undefined,changes:[]};
  const nextPerf=site.skipped?(state.perf??[]):addPerfSample(state.perf,nowMs,site);
  const nextGh=github&&!github.error?github.summary:(state.gh??null);
  const startedAt=state.startedAt??nowMs;
  const heartbeatDue=stateful&&(forceReport||drift.baselining||state.lastHeartbeatAt===null||nowMs-state.lastHeartbeatAt>=reportIntervalMs(env));
  const heartbeatTitle=forceReport?"Manual report":firstRun?"Monitor started":drift.baselining?"DNS baseline recorded":"Status report";

  let insights=null;
  if(heartbeatDue) { const incidents=(await readIncidents(env.STATE))??[]; insights=buildInsights({perf:nextPerf,startedAt,ct,gh:nextGh,audit},incidents,nowMs); }

  const alertEvents=evaluated.filter(e=>e.event&&!(inMaintenance&&(e.event==="down"||e.event==="reminder")));
  const alertEmbeds=alertEvents.length>3?[buildDigestEmbed(alertEvents)]:alertEvents.map(buildEventEmbed);

  let securityEmbed=null;
  if(heartbeatDue&&site.ok) {
    try {
      const home=await fetchHome(); extraDerivedCalls++;
      const spare=Math.max(0,spareOf());
      const exposureAllowance=Math.min(EXPOSURE_PROBES.length,Math.max(0,spare-1));
      const synth=await runSyntheticTests(home,spare-exposureAllowance,{nowMs,records:discovery.records}); extraDerivedCalls+=synth.calls;
      const httpsOk=synth.results.find(r=>r.id==="https_only")?.ok??true;
      const security=await runSecurityScan(home,httpsOk,exposureAllowance); extraDerivedCalls+=security.calls;
      securityEmbed=buildSecurityEmbed(security,synth);
    } catch(err){ console.error("Security scan failed:",err); }
  }

  const embeds=[
    ...alertEmbeds,
    ...drift.changes.map(buildChangeEmbed),
    ...(github?.notes?.length>0?[embed({title:"Auto-fix",color:COLORS.change,fields:[{name:"Action taken",value:github.notes.join("\n")}]})]:[]),
    ...(heartbeatDue?buildHeartbeatEmbed({title:heartbeatTitle,evaluated,discovery,resolver,insights,nowMs,inMaintenance}):[]),
    ...(securityEmbed?[securityEmbed]:[]),
  ];

  const riskyDrift=drift.changes.some(c=>RISKY_TYPES.has(c.key.split("|")[1]));
  const mention=evaluated.some(needsMention)||riskyDrift?mentionIdOf(env):null;
  const delivered=embeds.length===0||(await postEmbeds(env,embeds,mention));

  const failingIds=evaluated.filter(e=>!e.result.ok).map(e=>e.check.id);
  console.log(JSON.stringify({run:"full",dns:resolver.used(),github:github?.calls??0,extraCalls:extraDerivedCalls,audit:auditRan,maintenance:inMaintenance,failing:failingIds,changes:drift.changes.length,delivered}));

  if(!stateful) return delivered;
  const siteEval=evaluated.find(e=>e.check.id==="site");
  if(delivered&&!fastOwnsSite&&siteEval?.event) await recordIncident(env.STATE,siteEval.event,siteEval.prev,siteEval.next,nowMs);

  const keepOldDrift=!delivered&&(drift.changes.length>0||drift.baselining);
  const nextState={
    checks:Object.fromEntries(evaluated.map(e=>{ const silenced=inMaintenance&&(e.event==="down"||e.event==="reminder"); return[e.check.id,(delivered||!e.event)&&!silenced?e.next:e.prev]; })),
    lastHeartbeatAt:heartbeatDue&&delivered?nowMs:state.lastHeartbeatAt,
    records:keepOldDrift?state.records:drift.records,
    pending:keepOldDrift?state.pending:drift.pending,
    ct:ct??null, perf:nextPerf, audit, gh:nextGh, startedAt,
  };
  const nextJson=JSON.stringify(nextState);
  if(nextJson!==JSON.stringify(state)) await env.STATE.put(STATE_KEY,nextJson);
  return delivered;
}

// -- Fast site check -----------------------------------------------------------
let fastMemo=null;

async function runFastSiteCheck(env,now) {
  if(!env.STATE) return;
  const check=CHECKS.find(item=>item.id==="site");
  let prev=fastMemo;
  if(!prev) {
    try{ prev=(await env.STATE.get(FAST_STATE_KEY,"json"))??EMPTY_CHECK_STATE; }
    catch(err){ console.error("Fast check KV read failed:",err); return; }
  }
  const result=await checkSite(env,false);
  const{next,event}=evaluateCheck(prev,result,now.getTime(),FAST_FAILURES_BEFORE_ALERT,DEFAULT_REMINDER_INTERVAL_MS,"critical");
  if(event) {
    const mention=needsMention({check,event})?mentionIdOf(env):null;
    const sent=await postEmbeds(env,[buildEventEmbed({check,result,prev,next,event})],mention);
    if(!sent) return;
    await recordIncident(env.STATE,event,prev,next,now.getTime());
  }
  if(!sameState(next,prev)) await env.STATE.put(FAST_STATE_KEY,JSON.stringify(next));
  fastMemo=next;
  console.log(JSON.stringify({run:"fast",ok:result.ok,event:event??null}));
}

// -- Heartbeat ping ------------------------------------------------------------
async function pingHeartbeat(env) {
  if(!env.HEARTBEAT_PING_URL) return;
  try { const r=await fetchWithTimeout(env.HEARTBEAT_PING_URL,{method:"GET"},PING_TIMEOUT_MS); await r.body?.cancel().catch(()=>{}); }
  catch(err){ console.error("Heartbeat ping failed:",err); }
}

// -- Rate limiting -------------------------------------------------------------
async function isRateLimited(kv,ip,max=MAX_REPORTS_PER_HOUR,failClosed=false) {
  if(!kv) return failClosed;
  try {
    const key=`rl:${ip??"global"}:${new Date().toISOString().slice(0,13)}`;
    const count=Number((await kv.get(key))??0);
    if(count>=max) return true;
    await kv.put(key,String(count+1),{expirationTtl:7_200});
    return false;
  } catch { return failClosed; }
}

// -- Slash commands ------------------------------------------------------------
const json = (data,status=200) => new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json"}});
const EPHEMERAL = 64;

async function editReply(interaction,content) {
  if(!/^\d{5,25}$/.test(String(interaction.application_id??""))||!/^[\w.-]{20,500}$/.test(String(interaction.token??""))) return;
  await safeFetch(`${DISCORD_API}/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`,
    {method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({content})},DISCORD_TIMEOUT_MS);
}

// Returns an error message when the token is missing or wrong, null when it matches.
async function checkScanToken(interaction,env) {
  if(!env.SCAN_TOKEN) return "SCAN_TOKEN is not set on the worker, so /ping and /report are disabled.";
  const userId=String(interaction.member?.user?.id??interaction.user?.id??"unknown");
  if(!env.STATE) return "STATE KV is not bound, so /ping and /report are disabled.";
  const failKey=`tokenfail:${userId}:${new Date().toISOString().slice(0,13)}`;
  let fails;
  try { fails=Number((await env.STATE.get(failKey))??0); }
  catch { return "Could not check the token right now. Try again shortly."; }
  if(!Number.isFinite(fails)||fails>=MAX_TOKEN_FAILS_PER_HOUR) return "Too many wrong tokens. Try again in an hour.";
  const given=interaction.data?.options?.find(o=>o?.name==="token")?.value;
  if(typeof given==="string"&&given.length<=256&&timingSafeEqual(given,env.SCAN_TOKEN)) return null;
  await env.STATE.put(failKey,String(fails+1),{expirationTtl:7_200}).catch(()=>{});
  return "Wrong or missing token.";
}

async function handleInteraction(request,env,ctx) {
  if(!env.DISCORD_PUBLIC_KEY) return new Response("Interactions not configured",{status:503});
  const{overflow,body}=await readBodyCapped(request,INTERACTION_MAX_BYTES);
  if(overflow) return new Response("Payload too large",{status:413});
  const ok=await verifyDiscord(env.DISCORD_PUBLIC_KEY,request.headers.get("x-signature-ed25519"),request.headers.get("x-signature-timestamp"),body);
  if(!ok) return new Response("Bad signature",{status:401});
  let interaction;
  try{ interaction=JSON.parse(body); }catch{ return new Response("Bad request",{status:400}); }
  if(!interaction||typeof interaction!=="object") return new Response("Bad request",{status:400});
  if(interaction.type===1) return json({type:1});
  if(interaction.type!==2) return json({type:4,data:{content:"Unsupported interaction",flags:EPHEMERAL}});

  const name=interaction.data?.name;
  if(name==="ping"||name==="report"||name==="maintenance") {
    const denied=await checkScanToken(interaction,env);
    if(denied) return json({type:4,data:{content:denied,flags:EPHEMERAL}});
  }
  if(name==="maintenance") {
    const opt=(n)=>interaction.data?.options?.find(o=>o?.name===n)?.value;
    if(opt("state")==="off") {
      await env.STATE.delete(MAINTENANCE_KEY).catch(()=>{});
      return json({type:4,data:{content:"Maintenance mode off.",flags:EPHEMERAL}});
    }
    const hours=Math.min(24,Math.max(1,Math.floor(Number(opt("hours")??2))||2));
    await env.STATE.put(MAINTENANCE_KEY,"1",{expirationTtl:hours*3600});
    return json({type:4,data:{content:"Maintenance mode on for "+hours+"h. Down and reminder alerts are silenced.",flags:EPHEMERAL}});
  }
  if(name==="ping") {
    const state=await env.STATE?.get(STATE_KEY,"json").catch(()=>null);
    const failing=Object.entries(state?.checks??{}).filter(([,c])=>c.fails>0).map(([id])=>id);
    return json({type:4,data:{flags:EPHEMERAL,embeds:[embed({title:"Pong",color:COLORS.heartbeat,fields:[
      {name:"Domain",value:DOMAIN,inline:true},
      {name:"Last report",value:state?.lastHeartbeatAt?relativeTime(state.lastHeartbeatAt):"never",inline:true},
      {name:"Failing checks",value:failing.length?failing.join(", "):"none",inline:true},
    ]})]}});
  }
  if(name==="report") {
    const userId=String(interaction.member?.user?.id??interaction.user?.id??"unknown");
    if(await isRateLimited(env.STATE,`scan:${userId}`,MAX_SCANS_PER_HOUR,true))
      return json({type:4,data:{content:`Rate limited: max ${MAX_SCANS_PER_HOUR} reports per hour.`,flags:EPHEMERAL}});
    if(await env.STATE?.get(REPORT_LOCK_KEY).catch(()=>null))
      return json({type:4,data:{content:"A report is already running, try again in a couple of minutes.",flags:EPHEMERAL}});
    await env.STATE?.put(REPORT_LOCK_KEY,String(Date.now()),{expirationTtl:REPORT_LOCK_TTL_S}).catch(()=>{});
    ctx.waitUntil((async()=>{
      try {
        const delivered=await runMonitor(env,new Date(),{forceReport:true});
        await editReply(interaction,delivered?`Report posted in <#${env.DISCORD_CHANNEL_ID}>`:"Scan ran but posting to the channel failed");
      } catch(err){ console.error("Manual report failed:",err); await editReply(interaction,"Scan failed, check the worker logs"); }
      finally { await env.STATE?.delete(REPORT_LOCK_KEY).catch(()=>{}); }
    })());
    return json({type:5,data:{flags:EPHEMERAL}});
  }
  return json({type:4,data:{content:`Unknown command: ${String(name??"").replace(/[^\w-]/g,"").slice(0,32)||"?"}`,flags:EPHEMERAL}});
}

// -- Slash command registration -----------------------------------------------
const COMMANDS_KEY = "commands-registered-v3";
const TOKEN_OPTION = {type:3,name:"token",description:"Your SCAN_TOKEN",required:true,max_length:256};
const COMMANDS = [
  {name:"ping",description:"Check DomainGuard status",options:[TOKEN_OPTION]},
  {name:"report",description:"Run a scan and post a report",options:[TOKEN_OPTION]},
  {name:"maintenance",description:"Silence down alerts for a while",options:[
    {type:3,name:"state",description:"on or off",required:true,choices:[{name:"on",value:"on"},{name:"off",value:"off"}]},
    TOKEN_OPTION,
    {type:4,name:"hours",description:"Duration when turning on (default 2)",min_value:1,max_value:24},
  ]},
];
const RETRY_KEY = "commands-retry";
async function ensureCommands(env,{force=false}={}) {
  if(!force&&await env.STATE?.get(RETRY_KEY).catch(()=>null)) return {ok:false,detail:"Registration on cooldown after a failure"};
  const r=await registerCommands(env);
  if(!r.ok) await env.STATE?.put(RETRY_KEY,"1",{expirationTtl:3600}).catch(()=>{});
  return r;
}
async function registerCommands(env) {
  if(!env.DISCORD_BOT_TOKEN) return {ok:false,detail:"DISCORD_BOT_TOKEN is not set"};
  if(await env.STATE?.get(COMMANDS_KEY).catch(()=>null)) return {ok:true,detail:"Commands already registered"};
  const headers={"Content-Type":"application/json","Authorization":`Bot ${env.DISCORD_BOT_TOKEN}`};
  const me=await safeFetch(`${DISCORD_API}/applications/@me`,{headers},DISCORD_TIMEOUT_MS);
  if(me.error||!me.response.ok) { await me.response?.body?.cancel().catch(()=>{}); return {ok:false,detail:`Could not read the application (${me.response?.status??"network error"}). Check the bot token.`}; }
  const app=await me.response.json();
  const put=await safeFetch(`${DISCORD_API}/applications/${app.id}/commands`,{method:"PUT",headers,body:JSON.stringify(COMMANDS)},DISCORD_TIMEOUT_MS);
  if(put.error||!put.response.ok) {
    if(put.response) console.error("Command registration response:",(await put.response.text().catch(()=>"")).slice(0,500));
    return {ok:false,detail:`Registering commands failed (${put.response?.status??"network error"}). Check the worker logs.`};
  }
  await env.STATE?.put(COMMANDS_KEY,new Date().toISOString());
  return {ok:true,detail:`Registered /ping, /report and /maintenance for ${app.name}`};
}

// -- HTTP handler --------------------------------------------------------------
async function handleIodefReport(request,env) {
  if(!env.DISCORD_BOT_TOKEN||!env.DISCORD_CHANNEL_ID) return new Response("Server not configured",{status:500});
  const sourceIp=request.headers.get("cf-connecting-ip")??"unknown";
  if(await isRateLimited(env.STATE,sourceIp,MAX_REPORTS_PER_HOUR)) return new Response("Too many reports",{status:429,headers:{"Retry-After":"3600"}});
  const ct=stripControl(request.headers.get("content-type")??"unknown").slice(0,100);
  if(!/xml|json|octet-stream|text\/plain/i.test(ct)) return new Response("Unsupported content type",{status:415});
  const{overflow,body}=await readBodyCapped(request,MAX_BODY_BYTES);
  if(overflow) return new Response("Payload too large",{status:413});
  if(!body.trim()) return new Response("Empty report",{status:400});
  const fwdFor=request.headers.get("x-forwarded-for");
  let safeBody=body;
  try{ if(/^\s*[{[]/.test(body)) safeBody=JSON.stringify(JSON.parse(body),null,2); }catch{}
  safeBody=defuseMentions(stripControl(safeBody)).replaceAll("```","'''");
  const sent=await postEmbeds(env,[embed({title:"CAA iodef report received",color:COLORS.iodef,fields:[
    {name:"Source IP",value:fwdFor?`${sourceIp} (X-Forwarded-For, unverified: ${stripControl(fwdFor).slice(0,120)})`:sourceIp,inline:true},
    {name:"Content-Type",value:ct,inline:true},
    {name:"Report body",value:`\`\`\`\n${clip(safeBody,FIELD_LIMIT-10)}\n\`\`\``},
  ]})]);
  return new Response(sent?"OK":"Received but relay failed",{status:sent?200:502,headers:{"content-type":"text/plain"}});
}

const SECURITY_HEADERS = {
  "x-content-type-options":   "nosniff",
  "x-frame-options":          "DENY",
  "referrer-policy":          "no-referrer",
  "content-security-policy":  "default-src 'none'; frame-ancestors 'none'",
  "strict-transport-security":"max-age=31536000; includeSubDomains",
  "cross-origin-resource-policy":"same-origin",
};
const methodNotAllowed = (allow) => new Response("Method not allowed",{status:405,headers:{allow}});

function withSecurityHeaders(response) {
  const out=new Response(response.body,response);
  for(const[k,v]of Object.entries(SECURITY_HEADERS)) out.headers.set(k,v);
  if(!out.headers.has("cache-control")) out.headers.set("cache-control","no-store");
  return out;
}

async function handleSetup(request,env) {
  if(!["GET","POST"].includes(request.method)) return methodNotAllowed("GET, POST");
  const ip=request.headers.get("cf-connecting-ip")??"unknown";
  if(await isRateLimited(env.STATE,`setup:${ip}`,MAX_SETUP_PER_HOUR,true)) return new Response("Too many requests",{status:429,headers:{"Retry-After":"3600"}});
  if(env.SETUP_TOKEN) {
    const auth=request.headers.get("authorization")??"";
    if(!auth.startsWith("Bearer ")||!timingSafeEqual(auth.slice(7),env.SETUP_TOKEN)) return new Response("Unauthorized",{status:401,headers:{"www-authenticate":"Bearer"}});
  }
  const r=await ensureCommands(env,{force:true});
  return new Response(r.detail,{status:r.ok?200:500,headers:{"content-type":"text/plain"}});
}

async function routeRequest(request,env,ctx) {
  const{pathname}=new URL(request.url);
  const m=request.method;
  if(pathname==="/interactions") return m==="POST"?handleInteraction(request,env,ctx):methodNotAllowed("POST");
  if(pathname==="/") {
    if(m==="POST") return handleIodefReport(request,env);
    if(m==="GET"||m==="HEAD") return new Response(m==="HEAD"?null:`DomainGuard for ${DOMAIN}: POST CAA iodef reports here.`,{status:200,headers:{"content-type":"text/plain"}});
    return methodNotAllowed("GET, HEAD, POST");
  }
  if(pathname==="/setup") return handleSetup(request,env);
  if(pathname==="/health") {
    if(m!=="GET"&&m!=="HEAD") return methodNotAllowed("GET, HEAD");
    const state=await env.STATE?.get(STATE_KEY,"json").catch(()=>null);
    const allOk=Object.values(state?.checks??{}).every(c=>c.fails===0);
    return new Response(m==="HEAD"?null:JSON.stringify({domain:DOMAIN,ok:allOk}),{status:allOk?200:503,headers:{"content-type":"application/json"}});
  }
  return new Response("Not found",{status:404});
}

async function handleFetch(request,env,ctx) {
  try { return withSecurityHeaders(await routeRequest(request,env,ctx)); }
  catch(err) { console.error("Request failed:",err); return withSecurityHeaders(new Response("Internal error",{status:500})); }
}

// -- Entry points --------------------------------------------------------------
export default {
  fetch(request,env,ctx) {
    return handleFetch(request,env,ctx);
  },

  async scheduled(event,env,ctx) {
    ctx.waitUntil(ensureCommands(env).catch(err=>console.error("Command registration failed:",err)));
    if(event.cron===FAST_CRON) {
      if(fastSiteEnabled(env)) ctx.waitUntil(runFastSiteCheck(env,new Date(event.scheduledTime)));
      return;
    }
    ctx.waitUntil((async()=>{
      try{ await runMonitor(env,new Date(event.scheduledTime)); await pingHeartbeat(env); }
      catch(err){ console.error("Monitor run failed:",err); }
    })());
  },
};
