import {getStore} from "@netlify/blobs";
import {createHmac,timingSafeEqual} from "node:crypto";
import engine from "../../engine.js";
// Bot rules. target = profit per trade in USDT after fees, max = open trades per account, pause = minimum equity.
export const K={take:3,target:1,stop:3,arm:1.2,floor:1,keep:.7,max:5,pause:100,margin:20,leverage:[3,5,10],fee:.0006,pairs:15};
export const TF={"1m":60,"5m":300,"15m":900,"30m":1800,"1H":3600,"4H":14400,"1D":86400,"1W":604800};
// Paper account used by manual trading.
const fresh=()=>({bal:200,hist:[],man:[]});
const book=()=>({open:[],hist:[],rounds:{}});
// Bitget bot settings, with separate trades and history for paper, demo and live.
const sim=()=>({...book(),bal:200});
export const freshBot=()=>({mode:"paper",paper:sim(),on:false,margin:K.margin,lev:3,note:"Press Start to begin",demo:book(),live:book()});
const store=()=>getStore({name:"gold-bot",consistency:"strong"});
export function candles(g,count,sym="frxXAUUSD"){return new Promise((ok,no)=>{const ws=new WebSocket("wss://api.derivws.com/trading/v1/options/ws/public");
 const end=(f,v)=>{clearTimeout(timer);ws.close();f(v)},timer=setTimeout(()=>end(no,Error("Price feed timed out")),8000);
 ws.onopen=()=>ws.send(JSON.stringify({ticks_history:sym,style:"candles",granularity:Math.min(g,86400),count:g==604800?2000:count,end:"latest"}));
 ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.candles)end(ok,engine.agg(engine.parse(m.candles),g));else if(m.error)end(no,Error(m.error.message))};
 ws.onerror=()=>end(no,Error("Price feed unavailable"))})}
// Saves only if nobody else changed the data meanwhile, so devices and the bot never overwrite each other.
export async function update(key,change,init){const s=store();
 for(let i=0;i<5;i++){const cur=await s.getWithMetadata(key,{type:"json"}),u=change(cur?cur.data:init());
  const r=await s.setJSON(key,u,cur?{onlyIfMatch:cur.etag}:{onlyIfNew:true});if(r.modified)return u}
 throw Error("Busy, try again")}
export const read=async(key,init)=>await store().get(key,{type:"json"})||init();
const paper=n=>"user"+n,botKey=n=>"bitget"+n;
export const readPaper=n=>read(paper(n),fresh),updatePaper=(n,f)=>update(paper(n),f,fresh);
const norm=u=>u.paper?u:{...u,paper:sim()};
export const readBot=async n=>norm(await read(botKey(n),freshBot)),updateBot=(n,f)=>update(botKey(n),u=>f(norm(u)),freshBot);
const editBook=(n,mode,f)=>updateBot(n,u=>({...u,[mode]:f(u[mode])}));
// ---- Bitget Unified Trading Account API (v3) ----
const HOST="https://api.bitget.com",CAT="USDT-FUTURES",INTERVAL={60:"1m",300:"5m",900:"15m",1800:"30m",3600:"1H",14400:"4H",86400:"1D",604800:"1D"};
export function keys(n,mode){const s=n==1?"":"_"+n,p="BITGET_"+mode.toUpperCase()+"_",[key,secret,pass]=["KEY","SECRET","PASSPHRASE"].map(x=>(process.env[p+x+s]||"").trim());
 return key&&secret&&pass?{key,secret,pass,demo:mode=="demo"}:null}
// Public requests are spaced out to stay under Bitget's 20 per second limit.
let slot=0;
const pace=()=>{const now=Date.now();slot=Math.max(now,slot+65);return new Promise(r=>setTimeout(r,slot-now))};
export async function bitget(path,{params,body,auth}={}){
 const query=params?"?"+new URLSearchParams(params):"",json=body?JSON.stringify(body):"",method=body?"POST":"GET",headers={"Content-Type":"application/json",locale:"en-US"};
 if(auth){const ts=String(Date.now());Object.assign(headers,{"ACCESS-KEY":auth.key,"ACCESS-PASSPHRASE":auth.pass,"ACCESS-TIMESTAMP":ts,
  "ACCESS-SIGN":createHmac("sha256",auth.secret).update(ts+method+path+query+json).digest("base64")});if(auth.demo)headers.paptrading="1"}
 else await pace();
 const r=await fetch(HOST+path+query,{method,headers,body:body?json:undefined,signal:AbortSignal.timeout(8000)});
 const j=await r.json().catch(()=>null);
 if(!j)throw Object.assign(Error(r.status==403?"Bitget refused this server (403)":"Bitget did not answer (HTTP "+r.status+")"),{rejected:r.status==403||r.status==429});
 // For these codes, or a server error, an order may still have gone through.
 if(j.code!="00000")throw Object.assign(Error("Bitget: "+j.msg+" ("+j.code+")"),{code:j.code,rejected:r.status<500&&!["40010","40725","45001"].includes(j.code)});
 return j.data}
export const klines=async(s,g,limit)=>(await bitget("/api/v3/market/candles",{params:{category:CAT,symbol:s,interval:INTERVAL[g],limit}}))
 .map(c=>({t:c[0]/1000,o:+c[1],h:+c[2],l:+c[3],c:+c[4]})).sort((a,b)=>a.t-b.t);
export const tickers=async()=>Object.fromEntries((await bitget("/api/v3/market/tickers",{params:{category:CAT}})).map(t=>[t.symbol,{p:+t.lastPrice,turnover:+t.turnover24h}]));
// XAUUSDT plus the 14 busiest crypto USDT perpetuals by 24h turnover, refreshed hourly.
export async function getPairs(){const s=store(),old=await s.get("bitget-pairs2",{type:"json"});
 if(old&&Date.now()-old.at<36e5)return old.list;
 try{const all=await bitget("/api/v3/market/instruments",{params:{category:CAT}}),t=await tickers(),stable=["USDC","USDE","USD1"];
  const ok=all.filter(i=>i.quoteCoin=="USDT"&&i.type=="perpetual"&&i.status=="online"&&t[i.symbol]);
  const top=ok.filter(i=>i.symbol!="XAUUSDT"&&i.isRwa!="YES"&&(i.instrumentType||i.symbolType)=="crypto"&&!stable.includes(i.baseCoin)).sort((a,b)=>t[b.symbol].turnover-t[a.symbol].turnover);
  const list=[...ok.filter(i=>i.symbol=="XAUUSDT"),...top].slice(0,K.pairs).map(i=>({s:i.symbol,step:i.quantityMultiplier,dp:+i.quantityPrecision,min:+i.minOrderQty,tick:+i.priceMultiplier,pdp:+i.pricePrecision,minValue:+i.minOrderAmount||0}));
  await s.setJSON("bitget-pairs2",{at:Date.now(),list});return list}
 catch(e){if(old)return old.list;throw e}}
export async function wallet(auth){const a=await bitget("/api/v3/account/assets",{auth}),equity=+a.accountEquity;
 return{equity,wallet:equity-(+a.unrealisedPnl||0)}}
export const positions=async auth=>(await bitget("/api/v3/position/current-position",{auth,params:{category:CAT}})).list||[];
export const posSide=d=>d=="BUY"?"long":"short";
const held=async(auth,s,d)=>+((await positions(auth)).find(p=>p.symbol==s&&p.posSide==posSide(d))?.total||0);
// Hedge mode lets BUY and SELL trades on one pair stay open together.
export async function ensureHedge(auth){if((await bitget("/api/v3/account/settings",{auth})).holdMode!="hedge_mode")
 await bitget("/api/v3/account/set-hold-mode",{auth,body:{holdMode:"hedge_mode"}})}
export const pnl=(t,p)=>(t.d=="BUY"?p-t.e:t.e-p)*t.q-(t.e+p)*t.q*K.fee;
const order=(auth,s,d,q,link,close,extra)=>bitget("/api/v3/trade/place-order",{auth,body:{category:CAT,symbol:s,qty:String(q),side:(d=="BUY")!=close?"buy":"sell",orderType:"market",posSide:posSide(d),clientOid:link,...extra}});
// Looks up what an order really filled at. null = not known yet. Connection errors are thrown, never treated as "no order".
export async function filled(auth,s,link,tries=4){
 for(let i=0;i<tries;i++){
  try{const o=await bitget("/api/v3/trade/order-info",{auth,params:{clientOid:link}});
   if(o&&+o.cumExecQty>0&&+o.avgPrice>0)return{e:+o.avgPrice,q:+o.cumExecQty};
   if(o?.orderStatus=="cancelled")return{none:true}}
  catch(e){if(!(e.code=="25204"||/order.*(not exist|not found)/i.test(e.message)))throw e}
  if(i<tries-1)await new Promise(r=>setTimeout(r,300))}
 return null}
let lastId=0;
// Opens one trade. It is saved as pending first, so a timeout can never leave an untracked position.
export async function openLot(n,mode,auth,pair,d,price,{margin,lev,manual}){
 const step=+pair.step,dp=pair.dp,q=+(Math.floor(margin*lev/price/step+1e-9)*step).toFixed(dp);
 // Price where the profit after fees is the target, rounded outwards to Bitget's price step.
 const up=d=="BUY",step_=pair.tick||10**-pair.pdp,round=(v,f)=>+(f(v/step_)*step_).toFixed(pair.pdp);
 const tp=round(up?(price*(1+K.fee)+K.target/q)/(1-K.fee):(price*(1-K.fee)-K.target/q)/(1+K.fee),up?Math.ceil:Math.floor);
 // Bot: stop 3 times as far as the $1 distance. Manual: your own stop and target, both optional.
 const gap=K.stop*Math.abs(tp-price),sl=manual?(manual.sl?round(manual.sl,Math.round):undefined):round(up?price-gap:price+gap,Math.round);
 // Bot take profit: the price that makes $3 after fees. Trailing can close the trade earlier.
 const take=round(up?(price*(1+K.fee)+K.take/q)/(1-K.fee):(price*(1-K.fee)-K.take/q)/(1+K.fee),up?Math.ceil:Math.floor);
 const own=manual?{manual:true,...(manual.tp&&{tp:round(manual.tp,Math.round)})}:{tp:take};
 if(!manual&&gap/price>.8/lev)throw Error(`Position too small at ${lev}x: the stop would be near liquidation. Raise the margin`);
 if(q<pair.min||q*price<pair.minValue)throw Error(`$${margin} at ${lev}x is below Bitget's minimum order for ${pair.s}`);
 const info={tick:step_,pdp:pair.pdp,...own};
 // Paper trades fill at the latest Bitget price and are never sent to Bitget.
 if(mode=="paper"){const id=lastId=Math.max(Date.now(),lastId+1);return editBook(n,mode,b=>({...b,open:[...b.open,{id,s:pair.s,d,q,e:price,sl,lev,margin,...info}]}))}
 await ensureHedge(auth);
 await bitget("/api/v3/account/set-leverage",{auth,body:{category:CAT,symbol:pair.s,leverage:String(lev)}});
 const id=lastId=Math.max(Date.now(),lastId+1),link=`gb${n}-${pair.s.slice(0,14)}-${id}`,lot={id,link,s:pair.s,d,q,e:price,sl,lev,margin,...info,pending:true};
 await editBook(n,mode,b=>({...b,open:[...b.open,lot]}));
 // The stop loss is held by Bitget, so it works even if this server is down.
 try{await order(auth,pair.s,d,q,link,false,{...(sl&&{stopLoss:String(sl)}),...(own.tp&&{takeProfit:String(own.tp)})})}
 catch(e){if(e.rejected)await editBook(n,mode,b=>({...b,open:b.open.filter(x=>x.id!=id)}));throw e}
 const f=await filled(auth,pair.s,link).catch(()=>null);
 if(f?.none){await editBook(n,mode,b=>({...b,open:b.open.filter(x=>x.id!=id)}));throw Error("Bitget cancelled the "+pair.s+" order")}
 if(f)await editBook(n,mode,b=>({...b,open:b.open.map(x=>x.id==id?{...x,...f,pending:false}:x)}))}
export const retire=(b,t,x,extra)=>({...b,...(b.bal!==undefined&&{bal:b.bal+pnl(t,x)}),open:b.open.filter(o=>o.id!=t.id),hist:[{id:t.id,...(t.manual&&{manual:true}),s:t.s,d:t.d,q:t.q,e:t.e,x,v:pnl(t,x),at:Date.now(),...extra},...b.hist].slice(0,500)});
// Trailing: once profit reaches $1.20, moves the stop up to keep 70% of the best profit, never less than $1.
export async function trail(n,mode,auth,t,v){
 const up=t.d=="BUY",lock=Math.max(K.floor,v*K.keep),raw=up?(t.e*(1+K.fee)+lock/t.q)/(1-K.fee):(t.e*(1-K.fee)-lock/t.q)/(1+K.fee);
 const sl=+((up?Math.ceil:Math.floor)(raw/t.tick)*t.tick).toFixed(t.pdp),oid=t.lock||`gs${n}-${t.id}`;
 if(mode!="paper"){
  const place=()=>bitget("/api/v3/trade/place-strategy-order",{auth,body:{category:CAT,symbol:t.s,type:"tpsl",tpslMode:"partial",qty:String(t.q),side:up?"sell":"buy",posSide:posSide(t.d),stopLoss:String(sl),slOrderType:"market",clientOid:oid}});
  const move=()=>bitget("/api/v3/trade/modify-strategy-order",{auth,body:{clientOid:oid,qty:String(t.q),stopLoss:String(sl)}});
  // Try the other call if the first fails, in case an earlier reply was lost.
  await(t.lock?move().catch(place):place().catch(move))}
 await editBook(n,mode,b=>({...b,open:b.open.map(x=>x.id==t.id?{...x,sl,peak:v,lock:oid,slAt:Date.now()}:x)}))}
// Adds any missing stop loss and take profit to a bot trade opened by an earlier version.
export async function protect(n,mode,auth,t,pair,price){
 const up=t.d=="BUY",step=t.tick||pair?.tick||(pair&&10**-pair.pdp),pdp=t.pdp??pair?.pdp;if(!step)return;
 const at=v=>+(Math.round(v/step)*step).toFixed(pdp),level=money=>at(up?(t.e*(1+K.fee)+money/t.q)/(1-K.fee):(t.e*(1-K.fee)-money/t.q)/(1+K.fee));
 const tp=level(K.take),gap=K.stop*Math.abs(level(K.target)-t.e),sl=t.sl||at(up?t.e-gap:t.e+gap);
 // A level the price has already passed would be rejected, so it is left for the bot to close.
 const passed=up?price>=tp||price<=sl:price<=tp||price>=sl,guard=`gx${n}-${t.id}`;
 if(mode!="paper"&&!passed)await bitget("/api/v3/trade/place-strategy-order",{auth,body:{category:CAT,symbol:t.s,type:"tpsl",tpslMode:"partial",qty:String(t.q),side:up?"sell":"buy",posSide:posSide(t.d),takeProfit:String(tp),...(!t.sl&&{stopLoss:String(sl)}),clientOid:guard}})
  .catch(e=>{if(!/duplicate|exist/i.test(e.message))throw e});
 await editBook(n,mode,b=>({...b,open:b.open.map(x=>x.id==t.id?{...x,sl:x.sl||sl,tp,tick:step,pdp,...(mode!="paper"&&!passed&&{guard})}:x)}))}
// Closes one trade. It is claimed first, so the Close button and the bot cannot both sell it.
export async function closeLot(n,mode,auth,id,price){
 if(mode=="paper"){await editBook(n,mode,b=>{const t=b.open.find(x=>x.id==id);return t?retire(b,t,price):b});return true}
 let t;await editBook(n,mode,b=>{t=b.open.find(x=>x.id==id&&!x.pending&&!(Date.now()-x.closing<60000));return t?{...b,open:b.open.map(x=>x.id==id?{...x,closing:Date.now()}:x)}:b});
 if(!t)return false;
 const link=`gc${n}-${t.s.slice(0,14)}-${Date.now()}`;
 try{await order(auth,t.s,t.d,t.q,link,true)}
 catch(e){if(e.rejected){
   // If Bitget no longer holds the position, record it as closed there.
   if(await held(auth,t.s,t.d).catch(()=>null)===0){await editBook(n,mode,b=>retire(b,t,price,{external:true}));return true}
   await editBook(n,mode,b=>({...b,open:b.open.map(x=>x.id==id?{...x,closing:0}:x)}))}throw e}
if(t.guard)await bitget("/api/v3/trade/cancel-strategy-order",{auth,body:{clientOid:t.guard}}).catch(()=>{});
 if(t.lock)await bitget("/api/v3/trade/cancel-strategy-order",{auth,body:{clientOid:t.lock}}).catch(()=>{});
 const f=await filled(auth,t.s,link).catch(()=>null);
 await editBook(n,mode,b=>retire(b,t,f?.e||price));return true}
// Manual trades. units = 0.01 lot.
const PAIR={frxXAUUSD:[1,.3],frxEURUSD:[1000,.00012],frxGBPUSD:[1000,.00018],frxAUDUSD:[1000,.00015],frxUSDJPY:[1000,.015]};
const mpnl=(t,p)=>((t.d=="BUY"?p-t.e:t.e-p)-PAIR[t.s][1])*PAIR[t.s][0]/(t.s=="frxUSDJPY"?p:1);
const mclose=(u,t,p)=>{const v=mpnl(t,p);return{...u,bal:u.bal+v,man:u.man.filter(x=>x.id!=t.id),hist:[{...t,x:p,v,at:Date.now()},...u.hist].slice(0,500)}};
export function manual(u,data,now=Date.now()){let n=u,mf=0;
 for(const o of u.man||[]){const m=data[o.s];if(!m)continue;const last=m[m.length-1];if(now/1000-last.t>180){continue}
  let t={...o},exit;const buy=t.d=="BUY";
  const bars=[...m.slice(0,-1).filter(c=>c.t>t.seen),{t:t.seen,o:last.c,h:last.c,l:last.c}];
  for(const c of bars){
   if(t.e==null){if(t.up?c.h>=t.entry:c.l<=t.entry)t.e=t.up?Math.max(t.entry,c.o):Math.min(t.entry,c.o)}
   else if(t.sl&&(buy?c.l<=t.sl:c.h>=t.sl))exit=buy?Math.min(t.sl,c.o):Math.max(t.sl,c.o);
   else if(t.tp&&(buy?c.h>=t.tp:c.l<=t.tp))exit=t.tp;
   t.seen=c.t;if(exit)break}
  n={...n,man:n.man.map(x=>x.id==t.id?t:x)};
  if(exit)n=mclose(n,t,exit);else if(t.e!=null)mf+=mpnl(t,last.c)}
 return{...n,mf}}
async function openManual(n,b){
 if(!PAIR[b.s]||!["BUY","SELL"].includes(b.d))throw Error("Choose a pair and direction");
 const m=await candles(60,2,b.s),c=m[m.length-1];
 if(Date.now()/1000-c.t>180)throw Error("Market is closed");
 const entry=+b.entry||0,tp=+b.tp||0,sl=+b.sl||0,ref=entry||c.c,k=b.d=="BUY"?1:-1;
 if([entry,tp,sl].some(v=>v<0)||(tp&&(tp-ref)*k<=0)||(sl&&(ref-sl)*k<=0))throw Error("Take profit or stop loss is on the wrong side of the entry");
 return updatePaper(n,u=>{if((u.man||[]).length>=10)throw Error("10 manual trades already");
  return{...u,man:[...(u.man||[]),{id:Date.now(),s:b.s,d:b.d,e:entry?null:c.c,entry,up:entry>c.c,tp,sl,seen:Math.floor(Date.now()/60000)*60}]}})}
const users=()=>[1,2].map(n=>({n,name:process.env["USER"+n],pass:process.env["PASS"+n]})).filter(x=>x.name&&x.pass);
const sign=x=>x.n+"."+createHmac("sha256",x.pass).update("session:"+x.n+x.name).digest("hex");
const same=(a,b)=>{const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length==y.length&&timingSafeEqual(x,y)};
export default async req=>{try{
 const b=await req.json();
 if(b.action=="login"){const x=users().find(x=>same(x.name,b.name)&&same(x.pass,b.pass));
  if(!x){await new Promise(r=>setTimeout(r,1500));return Response.json({error:"Wrong username or password"},{status:401})}
  return Response.json({token:sign(x)})}
 const x=users().find(x=>same(sign(x),b.token));
 if(!x)return Response.json({error:"Please log in again"},{status:401});
 const n=x.n;
 if(b.action=="candles"){if(!/^[A-Z0-9]{2,20}USDT$/.test(b.s)||!TF[b.tf])throw Error("Unknown pair or timeframe");
  return Response.json({candles:await klines(b.s,TF[b.tf],1000)})}
 if(b.action=="start"){const cur=await readBot(n),auth=keys(n,cur.mode),margin=+b.margin,lev=+b.lev;
  if(!auth&&cur.mode!="paper")throw Error(`Add your Bitget ${cur.mode} API key, secret and passphrase in Netlify first`);
  if(!(margin>=5&&margin<=100000))throw Error("Margin per trade must be between 5 and 100000 USDT");
  if(!K.leverage.includes(lev))throw Error("Leverage must be 3x, 5x or 10x");
  if(b.mode!=cur.mode)throw Error("Account changed on another device, check it and press Start again");
  if(auth){await wallet(auth);await ensureHedge(auth)}
  await updateBot(n,u=>{if(u.mode!=b.mode)throw Error("Account changed, press Start again");return{...u,on:true,margin,lev,checked:0,since:Date.now(),note:"Started. Waiting for a sniper entry"}})}
 else if(b.action=="stop")await updateBot(n,u=>({...u,on:false,note:"Stopped. Open trades keep their stop loss and keep trailing"}));
 else if(b.action=="mode"){if(!["paper","demo","live"].includes(b.mode))throw Error("Unknown account");
  await updateBot(n,u=>{if(u.on)throw Error("Stop the bot before switching accounts");return{...u,mode:b.mode,note:"Press Start to begin"}})}
 else if(b.action=="reset"){const cur=await readBot(n);if(!cur.on){await editBook(n,cur.mode,k=>cur.mode=="paper"?sim():{...k,hist:[],rounds:{}});await updatePaper(n,fresh)}}
 else if(b.action=="closeBot"){const cur=await readBot(n),auth=keys(n,cur.mode);if(!auth&&cur.mode!="paper")throw Error("Bitget API key missing");
  const lot=cur[cur.mode].open.find(t=>t.id==b.id);if(lot)await closeLot(n,cur.mode,auth,lot.id,(await tickers())[lot.s].p)}
 else if(b.action=="manualBitget"){const cur=await readBot(n),mode=cur.mode,auth=keys(n,mode),margin=+b.margin,lev=+b.lev,sl=+b.sl||0,tp=+b.tp||0,d=b.d=="SELL"?"SELL":"BUY";
  if(b.mode!=mode)throw Error("Account changed, check it and try again");
  if(!auth&&mode!="paper")throw Error(`Add your Bitget ${mode} API key, secret and passphrase in Netlify first`);
  if(!(margin>=2&&margin<=100000))throw Error("Amount must be between 2 and 100000 USDT");
  if(!K.leverage.includes(lev))throw Error("Leverage must be 3, 5 or 10");
  const pair=(await getPairs()).find(p=>p.s==b.s);if(!pair)throw Error("Unknown pair");
  const price=(await tickers())[b.s].p,up=d=="BUY";
  if((tp&&(up?tp<=price:tp>=price))||(sl&&(up?sl>=price:sl<=price)))throw Error(`For a ${d} at ${price}, take profit must be ${up?"above":"below"} and stop loss ${up?"below":"above"}`);
  if(mode=="paper"&&cur.paper.open.reduce((a,t)=>a+t.margin,0)+margin>cur.paper.bal)throw Error("Not enough free paper balance");
  await openLot(n,mode,auth,pair,d,price,{margin,lev,manual:{sl,tp}})}
 else if(b.action=="open")await openManual(n,b);
 else if(b.action=="close"){const o=(await readPaper(n)).man?.find(t=>t.id==b.id);if(o){let p;
  if(o.e!=null){const m=await candles(60,2,o.s),c=m[m.length-1];if(Date.now()/1000-c.t>180)throw Error("Market is closed");p=c.c}
  await updatePaper(n,u=>{const t=u.man.find(t=>t.id==b.id);if(!t)return u;if(t.e==null)return{...u,man:u.man.filter(x=>x!==t)};if(!p)throw Error("Order just filled, press Close again");return mclose(u,t,p)})}}
 return Response.json({user:x.name,bot:await readPaper(n),bx:await view(n)});
}catch(e){return Response.json({error:e.message},{status:500})}};
// What the screen shows for the selected Bitget account.
async function view(n){const u=await readBot(n),{open,hist}=u[u.mode],auth=keys(n,u.mode);
 const out={mode:u.mode,on:u.on,checked:u.checked||0,since:u.since||0,margin:u.margin||K.margin,lev:u.lev||3,note:u.note,open,hist,pairs:["XAUUSDT"],account:null,error:""};
 try{out.pairs=(await getPairs()).map(p=>p.s);const t=await tickers();out.open=open.map(o=>({...o,now:t[o.s]?.p,v:t[o.s]?pnl(o,t[o.s].p):0}));
  if(u.mode=="paper")out.account={wallet:u.paper.bal,equity:u.paper.bal+out.open.reduce((a,o)=>a+o.v,0)};
  else if(auth)out.account=await wallet(auth);else out.error=`No Bitget ${u.mode} API key, secret and passphrase set in Netlify`}
 catch(e){out.error=e.message}
 return out}
