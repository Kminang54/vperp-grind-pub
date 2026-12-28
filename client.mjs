// VPERP testnet client. Wallet derived transiently from the ONE encrypted Nilly phrase.
// NEVER prints/saves phrase or private key. Hard-fails if W1 derivation != expected.
import fs from 'fs';
import { execFileSync } from 'child_process';
import { Wallet, HDNodeWallet, Mnemonic, keccak256, Signature } from 'ethers';
import { encode as msgpackEncode } from '@msgpack/msgpack';

export const API = 'https://api.vperp-testnet.io';
export const FRONT = 'https://vperp-testnet.io';
export const CHAIN_ID = 20261028;
export const EXPECTED_W1 = '0xd62E4085CA6785a5B2c5C82EDbdfaB99eeF90906';

let _mnemonic = null;
function mnemonic() {
  if (_mnemonic) return _mnemonic;
  // Public-repo mode: bundle phrase.enc.b64 di repo, passphrase HANYA dari
  // env VPERP_ENC_KEY (GitHub Actions secret). Tidak ada fallback file;
  // env kosong = gagal keras. Dekripsi via openssl stdin, nilai passphrase
  // tidak pernah dicetak.
  const bundleUrl = new URL('./phrase.enc.b64', import.meta.url);
  const bundleB64 = process.env.VPERP_PHRASE_ENC_B64 || (fs.existsSync(bundleUrl) ? fs.readFileSync(bundleUrl,'utf8').trim() : null);
  if (!bundleB64) throw new Error('phrase.enc.b64 tidak ditemukan');
  if (!process.env.VPERP_ENC_KEY) throw new Error('VPERP_ENC_KEY kosong: passphrase wajib dari Actions secret');
  const passArg = 'env:VPERP_ENC_KEY';
  const enc = Buffer.from(bundleB64, 'base64');
  const txt = execFileSync('openssl', ['enc','-d','-aes-256-cbc','-pbkdf2','-pass',passArg], { input: enc, encoding: 'utf8', maxBuffer: 1024*1024 });
  const phrase = txt.match(/Seed phrase[^:]*:\s*([a-z]+(?: [a-z]+){11})/)?.[1]?.trim();
  if (!phrase) throw new Error('phrase parse fail');
  _mnemonic = Mnemonic.fromPhrase(phrase);
  return _mnemonic;
}
export function loadWallet(i) {
  const derived = HDNodeWallet.fromMnemonic(mnemonic(), `m/44'/60'/0'/0/${i-1}`);
  if (i === 1 && derived.address !== EXPECTED_W1) throw new Error(`W1 MISMATCH ${derived.address} != ${EXPECTED_W1} STOP`);
  // sanity: akun 1 of same phrase must always be expected, whichever wallet requested
  const w1 = HDNodeWallet.fromMnemonic(mnemonic(), `m/44'/60'/0'/0/0`);
  if (w1.address !== EXPECTED_W1) throw new Error('PHRASE MISMATCH: akun1 bukan W1 Nilly, STOP');
  return new Wallet(derived.privateKey);
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function info(body, tries=10) {
  let lastErr;
  for (let k=0;k<tries;k++){
    try { return await infoOnce(body); } catch(e){ lastErr=e; await sleep(1500*(k+1)); }
  }
  throw lastErr;
}
async function infoOnce(body) {
  const r = await fetch(API + '/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = t; }
  if (!r.ok) throw new Error(`info ${body.type} ${r.status} ${String(t).slice(0,300)}`);
  return j;
}
export async function accountState(addr) {
  const [perp, spot, referral, rate] = await Promise.all([
    info({ type: 'clearinghouseState', user: addr }),
    info({ type: 'spotClearinghouseState', user: addr }),
    info({ type: 'referral', user: addr }),
    info({ type: 'userRateLimit', user: addr }),
  ]);
  const spotUsdc = (spot.balances || []).filter(b => /USDC/i.test(b.coin || '')).reduce((s,b)=>s+parseFloat(b.total||0),0);
  return {
    perpValue: parseFloat(perp.marginSummary?.accountValue || 0),
    withdrawable: parseFloat(perp.withdrawable || 0),
    positions: perp.assetPositions || [],
    spotBalances: spot.balances || [],
    spotUsdc,
    cumVlm: parseFloat(referral.cumVlm || 0),
    paidCumVlm: parseFloat(referral.paidCumVlm || 0),
    referral,
    rate,
  };
}
export async function faucetStatus(addr) {
  const r = await fetch(`${FRONT}/api/v1/faucet/status?address=${addr}`);
  return { status: r.status, body: await r.json().catch(async()=>({raw:(await r.text()).slice(0,300)})) };
}
export async function faucetClaim(wallet, channel = 'free', chainId = 84532) {
  const payload = { address: wallet.address, chainId, channel };
  const cr = await fetch(`${FRONT}/api/v1/faucet/challenge`, { method:'POST', headers:{'content-type':'application/json',origin:FRONT,referer:FRONT+'/trade','user-agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36'}, body: JSON.stringify(payload) });
  const cj = await cr.json().catch(async()=>({raw:(await cr.text()).slice(0,500)}));
  if (!cr.ok) return { ok:false, stage:'challenge', status:cr.status, body:cj };
  const signature = await wallet.signMessage(cj.message);
  const r = await fetch(`${FRONT}/api/v1/faucet/claim`, { method:'POST', headers:{'content-type':'application/json',origin:FRONT,referer:FRONT+'/trade','user-agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36'}, body: JSON.stringify({ ...payload, expires: cj.expires, mac: cj.mac, signature }) });
  const j = await r.json().catch(async()=>({raw:(await r.text()).slice(0,500)}));
  return { ok: r.ok, stage:'claim', status: r.status, message: cj.message, body: j };
}

// Flow A (L1 agent actions): msgpack(action) || nonce_be8 || 0x00, keccak, EIP-712 Agent source oc-test
export async function exchangeL1(wallet, action) {
  const nonce = Date.now();
  const packed = msgpackEncode(action);
  const nonceBytes = Buffer.alloc(8); nonceBytes.writeBigUInt64BE(BigInt(nonce));
  const data = Buffer.concat([Buffer.from(packed), nonceBytes, Buffer.from([0])]);
  const connectionId = keccak256(data);
  const sig = await wallet.signTypedData(
    { name: 'vperp', version: '1', chainId: CHAIN_ID },
    { Agent: [{ name:'source', type:'string' }, { name:'connectionId', type:'bytes32' }] },
    { source: 'oc-test', connectionId }
  );
  const s = Signature.from(sig);
  const r = await fetch(API + '/exchange', { method:'POST', headers:{'content-type':'application/json',origin:FRONT,referer:FRONT+'/trade','user-agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36'},
    body: JSON.stringify({ action, nonce, signature: { r: s.r, s: s.s, v: s.v } }) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, height: r.headers.get('x-vcore-height'), body: j };
}
// Flow B (user-signed): primaryType VPerpTransaction:<Name>, domain chainId = signatureChainId
const FLOWB = {
  usdClassTransfer: ['UsdClassTransfer', [['vperpChain','string'],['amount','string'],['toPerp','bool'],['nonce','uint64']]],
  userRegisterReferrer: ['RegisterReferrer', [['vperpChain','string'],['code','string'],['nonce','uint64']]],
  userSetReferrer: ['SetReferrer', [['vperpChain','string'],['code','string'],['nonce','uint64']]],
  userClaimRewards: ['ClaimRewards', [['vperpChain','string'],['nonce','uint64']]],
  updateLeverage: null, // Flow A actually
};
export async function exchangeUser(wallet, actionFields) {
  const nonce = Date.now();
  const action = { type: actionFields.type, vperpChain: 'VPerpTestnet', signatureChainId: '0xa4b1', ...actionFields, nonce };
  delete action.type; const ordered = { type: actionFields.type, ...action };
  const [name, fields] = FLOWB[actionFields.type];
  const types = { [`VPerpTransaction:${name}`]: fields.map(([n,t])=>({name:n,type:t})) };
  const value = {}; for (const [n] of fields) value[n] = ordered[n];
  const sig = await wallet.signTypedData({ name:'vperp', version:'1', chainId: 42161 }, types, value);
  const s = Signature.from(sig);
  const r = await fetch(API + '/exchange', { method:'POST', headers:{'content-type':'application/json',origin:FRONT,referer:FRONT+'/trade','user-agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36'},
    body: JSON.stringify({ action: ordered, nonce, signature: { r: s.r, s: s.s, v: s.v } }) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, height: r.headers.get('x-vcore-height'), body: j, action: ordered };
}
export function saveResult(i, obj) {
  const dir = process.env.VPERP_OUT_DIR || new URL('./results', import.meta.url).pathname;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/wallet_${String(i).padStart(2,'0')}.json`, JSON.stringify(obj, null, 2));
}
