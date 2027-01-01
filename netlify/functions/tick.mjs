import engine from "../../engine.js";
import {K,candles,manual,readPaper,updatePaper,readBot,updateBot,keys,getPairs,tickers,klines,wallet,positions,posSide,filled,openLot,closeLot,retire,pnl,trail,protect} from "./api.mjs";
const MIN_SCORE=90; // the bot ignores setups that score lower than this
const ema200=c=>c.reduce((e,x)=>e+(x.c-e)*2/201,c[0].c);
// Sniper entry: a 15m liquidity sweep with a momentum close, in the direction of the 1H 200 EMA,
// entered only when price pulls back to the setup's entry level (within 3 candles) and the stop is untouched.
export async function signal(s){const [c,h]=await Promise.all([klines(s,900,300),klines(s,3600,1000)]);
 const now=Date.now()/1000,a=c.filter(x=>x.t+900<=now),f=h.filter(x=>x.t+3600<=now);
 if(a.length<60||f.length<200||now-(a[a.length-1].t+900)>1000)return{skip:`only ${a.length} 15m and ${f.length} 1H candles, or old data`};
 let waiting=false;
 const side=f[f.length-1].c>ema200(f)?"BUY":"SELL",up=side=="BUY",price=c[c.length-1].c;
 for(let k=0;k<3;k++){const past=a.slice(0,a.length-k),set=engine.reversal(past).set;if(!set||set.dir!=side||set.conf<MIN_SCORE)continue;
  const bar=past[past.length-1].t,broken=c.some(x=>x.t>bar&&(up?x.l<=set.sl:x.h>=set.sl));
  if(broken)continue;waiting=true;
  if(up?price<=set.entry&&price>set.sl:price>=set.entry&&price<set.sl)return{d:side,sl:set.sl,bar,price}}
 return waiting?{waiting}:null}
// Has the stop or the target been reached since the trade opened? The stop is checked first.
export function hit(t,candles,price){const up=t.d=="BUY",c=candles.filter(x=>x.t*1000>=(t.slAt||t.id));
 const low=Math.min(price,...c.map(x=>x.l)),high=Math.max(price,...c.map(x=>x.h));
 if(up?low<=t.sl:high>=t.sl)return t.sl;if(up?high>=t.tp:low<=t.tp)return t.tp;return null}
async function run(n,mode,started){
 const u=await readBot(n),active=u.on&&u.mode==mode;
 if(!active&&!u[mode].open.length)return;
 const paper=mode=="paper",auth=keys(n,mode);if(!auth&&!paper)throw Error(`Bitget ${mode} API key missing`);
 const edit=f=>updateBot(n,x=>({...x,[mode]:f(x[mode])}));
 // Finish orders whose result was not seen last time.
 for(const t of u[mode].open.filter(t=>t.pending&&Date.now()-t.id>30000)){let f;try{f=await filled(auth,t.s,t.link,1)}
  catch(e){console.error("pending",t.s,e.message);
   // Only forget it if Bitget confirms there is no such position.
   if((await positions(auth)).some(p=>p.symbol==t.s&&p.posSide==posSide(t.d)&&+p.total>0))continue}
  await edit(b=>({...b,open:!f||f.none?b.open.filter(x=>x.id!=t.id):b.open.map(x=>x.id==t.id?{...x,...f,pending:false}:x)}))}
 const price=await tickers(),held=paper?[]:await positions(auth);
 let problem="";
 const known=(await readBot(n))[mode].open.filter(t=>!t.manual&&!t.pending&&!t.tp&&price[t.s]);
 if(known.length){const list=await getPairs();for(const t of known)try{await protect(n,mode,auth,t,list.find(p=>p.s==t.s),price[t.s].p)}catch(e){problem=`${t.s}: ${e.message}`}}
 const levels={};for(const t of (await readBot(n))[mode].open)if((t.sl||t.tp)&&price[t.s])
  try{levels[t.id]=hit(t,await klines(t.s,60,10),price[t.s].p)}catch(e){problem=`${t.s}: ${e.message}`}
 // Record trades that Bitget already closed (stop, target, by hand or liquidation).
 if(!paper)await edit(b=>{const left={};for(const p of held)left[p.symbol+(p.posSide=="long"?"BUY":"SELL")]=+p.total;let k=b;
  for(const t of [...b.open].sort((a,c)=>c.id-a.id)){const key=t.s+t.d;if(t.pending||Date.now()-t.id<30000||Date.now()-t.closing<60000)continue;
   if((left[key]||0)>=t.q*.999)left[key]-=t.q;else k=retire(k,t,levels[t.id]||price[t.s]?.p||t.e,{external:true})}
  return k});
 // Paper trades close at their level here. On Bitget this only catches a stop that did not fire.
 for(const t of (await readBot(n))[mode].open){const x=levels[t.id];if(!x||t.pending)continue;
  try{await closeLot(n,mode,auth,t.id,paper?x:price[t.s].p)}catch(e){problem=`${t.s}: ${e.message}`}}
 // Trailing profit, checked every minute.
 for(const t of (await readBot(n))[mode].open){const p=price[t.s]?.p;if(!p||t.pending||!t.tick||t.manual||levels[t.id])continue;const v=pnl(t,p);
  if(v>=K.arm&&v>(t.peak||0))try{await trail(n,mode,auth,t,v)}catch(e){problem=`${t.s}: ${e.message}`}}
 const float=b=>b.open.reduce((a,t)=>a+(price[t.s]?pnl(t,price[t.s].p):0),0);
 let equity;
 if(paper){const b=(await readBot(n)).paper;equity=b.bal+float(b);
  if(equity<=0){for(const t of b.open)await closeLot(n,mode,auth,t.id,price[t.s]?.p||t.e);
   return updateBot(n,x=>({...x,on:x.mode==mode?false:x.on,note:"Paper account wiped out: all trades closed"}))}}
 if(!active)return;
 const note=text=>updateBot(n,x=>x.on&&x.mode==mode?{...x,note:text,checked:Date.now()}:x);
 if(!paper)({equity}=await wallet(auth));
 if(equity<K.pause)return note(`No new trades while equity is under $${K.pause}`);
 const pairs=await getPairs(),signals=await Promise.all(pairs.map(p=>signal(p.s).catch(e=>{problem=`${p.s}: ${e.message}`;return null})));
 const opened=[],waiting=signals.filter(x=>x?.waiting).length,skipped=signals.filter(x=>x?.skip);
 if(skipped.length)problem=`${skipped.length} pairs skipped (${skipped[0].skip})`;
 for(let i=0;i<pairs.length;i++){const sig=signals[i],pair=pairs[i];if(!sig?.d)continue;
  if(Date.now()-started>20000)break;
  const now=await readBot(n);if(!now.on||now.mode!=mode)return;
  const open=now[mode].open.filter(t=>!t.manual),margin=now.margin||K.margin,lev=now.lev||3;
  if(open.length>=K.max)return note(`${K.max} trades open${problem&&". "+problem}`);
  // One trade per pair, and only once per candle.
  if(open.some(t=>t.s==pair.s)||now[mode].rounds[pair.s]==sig.bar)continue;
  if(paper&&open.reduce((a,t)=>a+(t.margin||0),margin)>equity){problem="Not enough paper balance for another trade";break}
  try{await openLot(n,mode,auth,pair,sig.d,sig.price,{margin,lev});opened.push(`${sig.d} ${pair.s}`);
   await edit(b=>({...b,rounds:{...b.rounds,[pair.s]:sig.bar}}))}
  catch(e){problem=`${pair.s}: ${e.message}`}}
 await note((opened.length?"Opened "+opened.join(", "):`Checked ${pairs.length} pairs: no entry yet, ${waiting} waiting for a pullback`)+(problem&&". "+problem))}
export default async()=>{const started=Date.now();
 await Promise.all([1,2].map(async n=>{
  // Manual paper trades (gold and forex).
  try{const u=await readPaper(n);if(u.man?.length){const data={};for(const s of new Set(u.man.map(t=>t.s)))data[s]=await candles(60,240,s);await updatePaper(n,u=>manual(u,data))}}
  catch(e){console.error("manual",n,e.message)}
  for(const mode of ["paper","demo","live"])try{await run(n,mode,started)}
   catch(e){console.error("bot",n,mode,e.message);await updateBot(n,x=>x.mode==mode?{...x,note:e.message,checked:Date.now()}:x).catch(()=>{})}}))};
export const config={schedule:"* * * * *"};
