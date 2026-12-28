// VPERP grind per wallet: bind referral (optional) -> faucet free -> transfer -> volume grind.
// Usage: node grind.mjs <walletIndex> [mode] [maxRounds]
//   mode: taker | maker | unlock (taker until cumVlm>=10500) | status
// Env: VPERP_REFERRAL_CODE (bind before first trade if set), VPERP_NOTIONAL (default auto), VPERP_OUT_DIR
import { loadWallet, info, exchangeL1, exchangeUser, accountState, faucetStatus, faucetClaim, sleep, saveResult } from './client.mjs';

const idx = parseInt(process.argv[2] || '1');
const mode = process.argv[3] || 'status';
const maxRounds = parseInt(process.argv[4] || '1000');
const w = loadWallet(idx);
const label = `VPERP W${idx} satu phrase Nilly akun ${idx}`;
console.log(label, w.address, 'mode', mode);

const ASSET = 1, COIN = 'ETH', TICK = 0.1, SZDEC = 4;
const dec = x => { let s = (typeof x === 'number' ? x.toFixed(SZDEC) : String(x)); if (s.includes('.')) s = s.replace(/0+$/,'').replace(/\.$/,''); return s; };
const tickPx = x => dec(Math.round(x / TICK) * TICK);
async function book(){ const b = await info({type:'l2Book',coin:COIN}); return {bid:parseFloat(b.levels[0][0].px), ask:parseFloat(b.levels[1][0].px), bidSz:parseFloat(b.levels[0][0].sz), askSz:parseFloat(b.levels[1][0].sz)}; }
async function order(buy, px, sz, tif, reduce=false){
  for(let k=0;k<5;k++){
    const r = await exchangeL1(w,{type:'order',orders:[{a:ASSET,b:buy,p:tickPx(px),s:dec(sz),r:reduce,t:{limit:{tif}}}],grouping:'na'});
    if(r.status===200) return r.body?.response?.data?.statuses?.[0];
    console.log('order http',r.status,JSON.stringify(r.body).slice(0,200),'retry',k);
    await sleep(3000*(k+1));
  }
  throw new Error('order failed after retries');
}
async function cancel(oid){ const r=await exchangeL1(w,{type:'cancel',cancels:[{a:ASSET,o:oid}]}); return r.body; }
async function position(){ const st=await accountState(w.address); const p=st.positions.find(x=>x.position.coin===COIN); return {st, pos:p?.position||null}; }

const result = { wallet: idx, label, address: w.address, mode, started_at: new Date().toISOString(), rounds: 0, log: [] };
let st = await accountState(w.address);
result.start = { perp: st.perpValue, spotUsdc: st.spotUsdc, cumVlm: st.cumVlm, paidCumVlm: st.paidCumVlm, referredBy: st.referral.referredBy, canBind: st.referral.canBindReferrer, canCreateCode: st.referral.canCreateCode };
console.log('start', JSON.stringify(result.start));

// 2) faucet free claim if balance low and not claimed
let fs_ = await faucetStatus(w.address);
result.faucetBefore = fs_.body;
if (!fs_.body?.channels?.free?.claimed && st.perpValue + st.spotUsdc < 100) {
  for(let k=0;k<6;k++){
    const c = await faucetClaim(w,'free',84532);
    console.log('faucet claim try',k,JSON.stringify(c.body));
    result.faucetClaim = c;
    if(c.ok) break;
    await sleep(15000);
  }
  for(let k=0;k<18;k++){ await sleep(10000); st=await accountState(w.address); console.log('faucet poll',k,'perp',st.perpValue,'spot',st.spotUsdc); if(st.perpValue>0||st.spotUsdc>0) break; }
}
// refill channels (social) only if equity<50 and channel unclaimed AND env allows
if (process.env.VPERP_REFILL_CHANNEL && st.perpValue + st.spotUsdc < 50) {
  const ch = process.env.VPERP_REFILL_CHANNEL;
  fs_ = await faucetStatus(w.address);
  if (!fs_.body?.channels?.[ch]?.claimed) {
    const c = await faucetClaim(w,ch,84532);
    console.log('refill claim',ch,JSON.stringify(c.body));
    result.refillClaim = {channel:ch,...c};
    for(let k=0;k<18;k++){ await sleep(10000); st=await accountState(w.address); if(st.perpValue>0||st.spotUsdc>0) break; }
  }
}
// 3) transfer spot -> perp
st = await accountState(w.address);
if (st.spotUsdc > 0) {
  const amt = dec(Math.floor(st.spotUsdc*100)/100);
  const r = await exchangeUser(w,{type:'usdClassTransfer',amount:amt,toPerp:true});
  console.log('transfer spot->perp',amt,r.status,JSON.stringify(r.body));
  await sleep(3000); st = await accountState(w.address);
}
// bind referral AFTER funding (account must exist) but BEFORE first trade
const refCode = process.env.VPERP_REFERRAL_CODE;
if (refCode && idx !== 1 && !st.referral.referredBy && st.referral.canBindReferrer) {
  const r = await exchangeUser(w,{type:'userSetReferrer',code:refCode});
  console.log('bind referral', refCode, r.status, JSON.stringify(r.body));
  result.bindReferral = { code: refCode, status: r.status, body: r.body };
  await sleep(2000);
  st = await accountState(w.address);
  console.log('referredBy now', JSON.stringify(st.referral.referredBy));
  result.referredBy = st.referral.referredBy;
}


console.log('funded perp',st.perpValue,'cumVlm',st.cumVlm);
if (mode === 'status') { result.end={perp:st.perpValue,cumVlm:st.cumVlm,paidCumVlm:st.paidCumVlm,referredBy:st.referral.referredBy}; saveResult(idx,result); console.log(JSON.stringify(result,null,2)); process.exit(0); }

// close any existing ETH position first (taker)
{
  const {pos} = await position();
  if (pos && parseFloat(pos.szi)!==0) {
    const sz = Math.abs(parseFloat(pos.szi)); const b=await book();
    const buy = parseFloat(pos.szi)<0;
    console.log('closing existing pos',pos.szi,'taker');
    console.log(JSON.stringify(await order(buy, buy?b.ask*1.01:b.bid*0.99, sz, 'Ioc', true)));
    await sleep(2000);
  }
  const oo = await info({type:'openOrders',user:w.address});
  for (const o of oo) { console.log('cancel stale',o.oid,JSON.stringify(await cancel(o.oid))); }
}

const targetVlm = mode==='unlock' ? 10500 : Infinity;
let consecutiveFail = 0;
while (result.rounds < maxRounds) {
  st = await accountState(w.address);
  const bal = st.perpValue;
  if (st.cumVlm >= targetVlm) { console.log('target volume reached',st.cumVlm); break; }
  const stopBal=parseFloat(process.env.VPERP_STOP_BAL||'60'); if (bal < stopBal) { console.log('balance reserve stop',bal,'stopBal',stopBal); break; }
  // notional: leverage 25 cross default; use ~15x balance capped 20000, min 500
  const notional = Math.min(24000, Math.max(500, bal*20));
  const b0 = await book(); const mid=(b0.bid+b0.ask)/2;
  const sz = Math.floor((notional/mid)*10000)/10000;
  const roundStart = Date.now(); const vlm0=st.cumVlm, bal0=bal;
  try {
    if (mode==='maker') {
      // Alo buy at bid+tick if spread allows, else bid; wait fill max 120s, reprice once
      let filledSz=0;
      for(let attempt=0; attempt<3 && filledSz<sz*0.99; attempt++){
        const b=await book();
        const px = (b.ask-b.bid)>TICK*1.5 ? b.bid+TICK : b.bid;
        const s = await order(true, px, dec(sz-filledSz), 'Alo');
        console.log(`r${result.rounds+1} maker buy attempt${attempt} px${tickPx(px)} sz${dec(sz-filledSz)}`,JSON.stringify(s));
        const oid=s?.resting?.oid;
        if(s?.filled){ filledSz+=parseFloat(s.filled.totalSz); break; }
        if(!oid) break;
        for(let k=0;k<24;k++){ await sleep(5000); const {pos}=await position(); filledSz=pos?Math.abs(parseFloat(pos.szi)):0; if(filledSz>=sz*0.99) break; }
        const oo=await info({type:'openOrders',user:w.address});
        if(oo.find(o=>o.oid===oid)) await cancel(oid);
        const {pos}=await position(); filledSz=pos?Math.abs(parseFloat(pos.szi)):0;
      }
      if(filledSz<=0){ console.log('maker buy no fill'); consecutiveFail++; if(consecutiveFail>=3) break; continue; }
      // maker sell at ask-tick if spread allows
      let remaining=filledSz;
      for(let attempt=0; attempt<3 && remaining>0.0001; attempt++){
        const b=await book();
        const px=(b.ask-b.bid)>TICK*1.5?b.ask-TICK:b.ask;
        const s=await order(false,px,dec(remaining),'Alo',true);
        console.log(`r${result.rounds+1} maker sell attempt${attempt} px${tickPx(px)} sz${dec(remaining)}`,JSON.stringify(s));
        const oid=s?.resting?.oid;
        if(s?.filled){ remaining-=parseFloat(s.filled.totalSz); break; }
        if(!oid) break;
        for(let k=0;k<24;k++){ await sleep(5000); const {pos}=await position(); remaining=pos?Math.abs(parseFloat(pos.szi)):0; if(remaining<=0.0001) break; }
        const oo=await info({type:'openOrders',user:w.address});
        if(oo.find(o=>o.oid===oid)) await cancel(oid);
        const {pos}=await position(); remaining=pos?Math.abs(parseFloat(pos.szi)):0;
      }
      if(remaining>0.0001){ const b=await book(); console.log('taker close remainder',remaining,JSON.stringify(await order(false,b.bid*0.99,dec(remaining),'Ioc',true))); }
    } else {
      // taker round trip; wait for tight spread
      for(let g=0;g<6;g++){ const bb=await book(); if(bb.ask-bb.bid<=0.5) break; console.log('spread wide',bb.bid,bb.ask,'wait'); await sleep(5000); }
      const b0b=await book();
      const s1 = await order(true, b0b.ask*1.005, sz, 'Ioc');
      if(!s1?.filled){ console.log('taker buy not filled',JSON.stringify(s1)); consecutiveFail++; if(consecutiveFail>=5) break; await sleep(3000); continue; }
      const filledSz=parseFloat(s1.filled.totalSz);
      await sleep(800);
      const b1=await book();
      const s2 = await order(false, b1.bid*0.995, dec(filledSz), 'Ioc', true);
      if(!s2?.filled){ console.log('taker sell not filled',JSON.stringify(s2)); const b2=await book(); console.log('retry close',JSON.stringify(await order(false,b2.bid*0.99,dec(filledSz),'Ioc',true))); }
    }
    consecutiveFail=0;
    result.rounds++;
    await sleep(1200);
    st=await accountState(w.address);
    const entry={round:result.rounds, sec:Math.round((Date.now()-roundStart)/1000), vlmDelta:+(st.cumVlm-vlm0).toFixed(2), balDelta:+(st.perpValue-bal0).toFixed(4), cumVlm:st.cumVlm, perp:st.perpValue};
    result.log.push(entry);
    console.log('round done',JSON.stringify(entry));
    if(result.rounds%10===0) saveResult(idx,{...result,end:{perp:st.perpValue,cumVlm:st.cumVlm,paidCumVlm:st.paidCumVlm}});
  } catch(e){
    console.log('round error',String(e).slice(0,300));
    consecutiveFail++; if(consecutiveFail>=5) break;
    await sleep(10000);
    // ensure flat
    try{ const {pos}=await position(); if(pos){ const b=await book(); const sz=Math.abs(parseFloat(pos.szi)); const buy=parseFloat(pos.szi)<0; await order(buy,buy?b.ask*1.01:b.bid*0.99,dec(sz),'Ioc',true);} }catch{}
  }
}
st=await accountState(w.address);
result.end={perp:st.perpValue,spotUsdc:st.spotUsdc,cumVlm:st.cumVlm,paidCumVlm:st.paidCumVlm,referredBy:st.referral.referredBy,canCreateCode:st.referral.canCreateCode,claimableRewards:st.referral.claimableRewards,positions:st.positions};
result.faucetAfter=(await faucetStatus(w.address)).body;
result.finished_at=new Date().toISOString();
saveResult(idx,result);
console.log('FINAL',JSON.stringify(result.end),'rounds',result.rounds);
