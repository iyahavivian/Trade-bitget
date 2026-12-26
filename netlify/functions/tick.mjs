import engine from "../../engine.js";
import {K,TF,candles,manual,readPaper,updatePaper,readBot,updateBot,keys,getPairs,tickers,klines,wallet,positions,posSide,filled,openLot,closeLot,retire,pnl} from "./api.mjs";
const ema200=c=>c.reduce((e,x)=>e+(x.c-e)*2/201,c[0].c);
// Same entry rules as before, applied to each pair: follow the 15m trend for 5 trades, then take the opposite side.
export function decide(round={},open,dirs,bar,side){
 let r={side:round.side,with:round.with||0,against:round.against||0,bar:round.bar};
 if(r.side!=side||(r.with>=K.trend&&!open.some(t=>t.d==side)))r={...r,side,with:0,against:0};
 const hedge=r.with>=K.trend||open.filter(t=>t.d==side).length>=K.trend,want=hedge?(side=="BUY"?"SELL":"BUY"):side;
 if(bar==r.bar||!dirs.includes(want))return{round:r};
 return{round:r,want,next:{...r,bar,with:r.with+(hedge?0:1),against:r.against+(hedge?1:0)}}}
async function signal(s,tf){const g=TF[tf],[c,m15]=await Promise.all([klines(s,g,401),klines(s,900,1000)]);
 if(!c.length||Date.now()/1000-c[c.length-1].t>g+180)return null;
 const a=c.slice(0,-1),h=m15.slice(0,-1);if(a.length<60||h.length<200)return null;
 const dirs=[engine.crt(a),engine.reversal(a).set,engine.trend(a).set].filter(Boolean).map(x=>x.dir);
 return{dirs,bar:a[a.length-1].t,side:h[h.length-1].c>ema200(h)?"BUY":"SELL",price:c[c.length-1].c}}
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
 // Drop trades that were closed or liquidated on Bitget itself.
 if(!paper)await edit(b=>{const left={};for(const p of held)left[p.symbol+(p.posSide=="long"?"BUY":"SELL")]=+p.total;let k=b;
  for(const t of [...b.open].sort((a,c)=>c.id-a.id)){const key=t.s+t.d;if(t.pending||Date.now()-t.id<30000||Date.now()-t.closing<60000)continue;
   if((left[key]||0)>=t.q*.999)left[key]-=t.q;else k=retire(k,t,price[t.s]?.p||t.e,{external:true})}
  return k});
 // Trailing profit: arms at $2, then closes when profit falls back to 70% of its peak.
 let problem="";
 for(const t of (await readBot(n))[mode].open){const p=price[t.s]?.p;if(!p||t.pending)continue;const v=pnl(t,p);
  try{if(t.peak>=K.arm&&v<=Math.max(K.arm,t.peak*K.keep))await closeLot(n,mode,auth,t.id,p);
   else if(v>t.peak)await edit(b=>({...b,open:b.open.map(x=>x.id==t.id?{...x,peak:v}:x)}))}
  catch(e){problem=`${t.s}: ${e.message}`}}
 const float=b=>b.open.reduce((a,t)=>a+(price[t.s]?pnl(t,price[t.s].p):0),0);
 let equity;
 if(paper){const b=(await readBot(n)).paper;equity=b.bal+float(b);
  if(equity<=0){for(const t of b.open)await closeLot(n,mode,auth,t.id,price[t.s]?.p||t.e);
   return updateBot(n,x=>({...x,on:x.mode==mode?false:x.on,note:"Paper account wiped out: all trades closed"}))}}
 if(!active)return;
 const note=text=>updateBot(n,x=>x.on&&x.mode==mode?{...x,note:text}:x);
 if(!paper)({equity}=await wallet(auth));
 if(equity<K.pause)return note(`No new trades while equity is under $${K.pause}`);
 const pairs=await getPairs(),signals=await Promise.all(pairs.map(p=>signal(p.s,u.tf).catch(e=>{problem=`${p.s}: ${e.message}`;return null})));
 const opened=[];
 for(let i=0;i<pairs.length;i++){const sig=signals[i],pair=pairs[i];if(!sig)continue;
  if(Date.now()-started>20000)break;
  const now=await readBot(n);if(!now.on||now.mode!=mode)return;
  if(now[mode].open.length>=K.max)return note(`${K.max} trades open${problem&&". "+problem}`);
  const d=decide(now[mode].rounds[pair.s],now[mode].open.filter(t=>t.s==pair.s),sig.dirs,sig.bar,sig.side);
  let round=d.round;
  if(d.want){try{await openLot(n,mode,auth,pair,d.want,sig.price,now.size);round=d.next;opened.push(`${d.want} ${pair.s}`)}
   catch(e){problem=`${pair.s}: ${e.message}`}}
  await edit(b=>({...b,rounds:{...b.rounds,[pair.s]:round}}))}
 await note((opened.length?"Opened "+opened.join(", "):`Scanned ${pairs.length} pairs: waiting for setups`)+(problem&&". "+problem))}
export default async()=>{const started=Date.now();
 await Promise.all([1,2].map(async n=>{
  // Manual paper trades (gold and forex).
  try{const u=await readPaper(n);if(u.man?.length){const data={};for(const s of new Set(u.man.map(t=>t.s)))data[s]=await candles(60,240,s);await updatePaper(n,u=>manual(u,data))}}
  catch(e){console.error("manual",n,e.message)}
  for(const mode of ["paper","demo","live"])try{await run(n,mode,started)}
   catch(e){console.error("bot",n,mode,e.message);await updateBot(n,x=>x.mode==mode?{...x,note:e.message}:x).catch(()=>{})}}))};
export const config={schedule:"* * * * *"};
