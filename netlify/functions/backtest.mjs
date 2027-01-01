// Replays the bot's entries for one pair and compares three exit rules. Read only: places no orders.
import engine from "../../engine.js";
import api,{K,bitget,getPairs} from "./api.mjs";
const DAY=864e5,sleep=ms=>new Promise(r=>setTimeout(r,ms));
// Spaced out, and retried after a pause when Bitget says there are too many requests.
async function ask(params){
 for(let i=0;;i++){await sleep(120);
  try{return await bitget("/api/v3/market/history-candles",{params})}
  catch(e){if(i>=4||!/429|too many/i.test(e.message))throw e;await sleep(1000*(i+1))}}}
async function history(symbol,interval,sec,from){
 const got=new Map();let end=Date.now();
 while(end>from){
  const rows=await ask({category:"USDT-FUTURES",symbol,interval,endTime:String(end),limit:"100"});
  if(!rows.length)break;
  for(const c of rows)got.set(+c[0],{t:c[0]/1000,o:+c[1],h:+c[2],l:+c[3],c:+c[4]});
  const oldest=Math.min(...rows.map(c=>+c[0]));if(oldest>=end)break;end=oldest-1}
 return [...got.values()].filter(x=>(x.t+sec)*1000<=Date.now()).sort((a,b)=>a.t-b.t)}
const RULES={current:{arm:K.arm},later:{arm:2},setup:{}};
export function simulate(m5,m15,h1,start,margin,lev){
 const f=K.fee,sets=m15.map((_,i)=>i<60?null:engine.reversal(m15.slice(i-59,i+1)).set);
 let e=h1[0].c;const ema=h1.map(x=>e+=(x.c-e)*2/201);
 const out={};
 for(const [name,rule] of Object.entries(RULES)){
  const trades=[];let t=null,a=-1,h=-1,used=0;
  for(const x of m5){
   while(a+1<m15.length&&m15[a+1].t+900<=x.t)a++;
   while(h+1<h1.length&&h1[h+1].t+3600<=x.t)h++;
   if(!t&&x.t>=start&&h>=200){
    const up=h1[h].c>ema[h],d=up?1:-1;
    for(let k=0;k<3&&a-k>=0;k++){const i=a-k,s=sets[i];
     if(!s||(s.dir=="BUY")!=up||m15[i].t==used)continue;
     const after=m5.filter(y=>y.t>=m15[i].t+900&&y.t<x.t);
     if(after.some(y=>up?y.l<=s.sl:y.h>=s.sl))continue;
     if((x.o-s.sl)*d<=0||(up?x.l>s.entry:x.h<s.entry))continue;
     const p=up?Math.min(x.o,s.entry):Math.max(x.o,s.entry),risk=Math.abs(p-s.sl);
     // Setup rule: size so a stop costs about $3, never more than 10x the margin.
     const q=name=="setup"?Math.min(3/(risk+2*p*f),margin*10/p):margin*lev/p;
     const level=money=>up?(p*(1+f)+money/q)/(1-f):(p*(1-f)-money/q)/(1+f);
     const sl=name=="setup"?s.sl:p-d*K.stop*Math.abs(level(K.target)-p);
     const tp=name=="setup"?p+d*1.5*risk:level(K.take);
     t={d,p,q,sl,tp,level,peak:0,at:x.t,fresh:true};used=m15[i].t;break}}
   if(!t)continue;
   const {d,fresh}=t;t.fresh=false;
   let exit=null;
   // Stop is checked first: the order of prices inside a candle is unknown.
   if(d>0?x.l<=t.sl:x.h>=t.sl)exit=fresh?t.sl:d>0?Math.min(t.sl,x.o):Math.max(t.sl,x.o);
   else if(!fresh&&(d>0?x.h>=t.tp:x.l<=t.tp))exit=t.tp;
   if(exit!==null){trades.push({at:t.at,v:(exit-t.p)*d*t.q-(exit+t.p)*t.q*f});t=null;continue}
   const v=(x.c-t.p)*d*t.q-(x.c+t.p)*t.q*f;
   if(rule.arm&&v>=rule.arm&&v>t.peak){t.peak=v;t.sl=t.level(Math.max(K.floor,v*K.keep))}
  }
  out[name]=trades}
 return out}
export default async req=>{try{
 const b=await req.json();
 // Same login as the app.
 const check=await api(new Request(req.url,{method:"POST",body:JSON.stringify({action:"check",token:b.token})}));
 if(check.status==401)return check;
 const pairs=(await getPairs()).map(p=>p.s);
 if(!b.s)return Response.json({pairs});
 if(!pairs.includes(b.s))throw Error("Unknown pair");
 const days=Math.min(Math.max(+b.days||21,7),30),from=Date.now()-days*DAY;
 const m5=await history(b.s,"5m",300,from),m15=await history(b.s,"15m",900,from-DAY),h1=await history(b.s,"1H",3600,from-30*DAY);
 if(!m5.length||h1.length<200)return Response.json({skip:true});
 return Response.json({start:from/1000,trades:simulate(m5,m15,h1,from/1000,+b.margin||K.margin,+b.lev||3)});
}catch(e){return Response.json({error:e.message},{status:500})}};
