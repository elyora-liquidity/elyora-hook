// Elyora on-chain core: token metadata, pool discovery, quotes and Universal Router calldata.
// Works in the browser (ethers from CDN) and in Node tests (ethers from npm): pass the ethers module in.
export const ELYSIUM = {
  chainId: 99901,
  chainHex: '0x1863d',
  rpc: 'https://rpc.elysium.kinetiq.xyz',
  rpcBackup: 'https://rpc.elyscan.live',
  explorer: 'https://elysium.kinetiq.xyz/explorer',
  POOL_MANAGER: '0xe2e105d3f7209a9da11f83ccf3e7398a753823f1',
  V4_QUOTER: '0x379f556c5a748bd7cc9baf0f7a344094ac1814f5',
  STATE_VIEW: '0x27ed73ae0652fdcf71d6793412a7525f32be9dfe',
  POSITION_MANAGER: '0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518',
  UNIVERSAL_ROUTER: '0xa13f7611115752deb2b13813bdde16a5073e4b45',
  PERMIT2: '0x000000000022d473030f116ddee9f6b43ac78ba3',
  WHYPE: '0xba876237b0f021a6c6d852d6c26e107997cc5e81',
  V3_FACTORY: '0x1707327f626496a7b5b3872e7e4d2879df7d7a9f',
  V3_QUOTER: '0x204faca1764b154221e35c0d20abb3c525710498',
  MONTRA_HOOK: '0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec',
  POOL_MANAGER_BLOCK: 256083,
};
export const NATIVE = '0x0000000000000000000000000000000000000000';
// Elyora Pools are plain Uniswap v4 pools (no hook) that use these tick spacings. No other pool on Elysium uses them,
// so any pool with one of these keys was opened through Elyora, and anyone can find them from the PoolManager's Initialize events.
export const ELYORA_TIERS = [
  { fee: 500, tickSpacing: 11, label: '0.05%' }, { fee: 3000, tickSpacing: 61, label: '0.3%' }, { fee: 10000, tickSpacing: 201, label: '1%' },
  { fee: 20000, tickSpacing: 201, label: '2%' }, { fee: 50000, tickSpacing: 201, label: '5%' },
];
export const ELYORA_START_BLOCK = 12866000; // first block Elyora Pools can exist in
export const isElyoraKey = k => !!k && String(k.hooks).toLowerCase() === NATIVE && ELYORA_TIERS.some(t => t.fee === Number(k.fee) && t.tickSpacing === Number(k.tickSpacing));
const MONTRA_FEE = 0x800000; // dynamic-fee flag
const MONTRA_TICK_SPACING = 200;
const IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
const MSG_SENDER = '0x0000000000000000000000000000000000000001';
const ADDRESS_THIS = '0x0000000000000000000000000000000000000002';

// Universal Router commands and v4 actions (from Uniswap's Commands.sol / Actions.sol)
const CMD = { V3_SWAP_EXACT_IN: 0x00, SWEEP: 0x04, PERMIT2_PERMIT: 0x0a, WRAP_ETH: 0x0b, UNWRAP_WETH: 0x0c, V4_SWAP: 0x10 };
const ACT = { SWAP_EXACT_IN_SINGLE: 0x06, SWAP_EXACT_IN: 0x07, SETTLE_ALL: 0x0c, TAKE_ALL: 0x0f };

const POOL_KEY = 'tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)';
const ABI = {
  erc20: ['function name() view returns (string)', 'function symbol() view returns (string)', 'function decimals() view returns (uint8)',
    'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)', 'function logo() view returns (string)', 'function description() view returns (string)',
    'function creator() view returns (address)', 'function factory() view returns (address)'],
  stateView: ['function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
    'function getLiquidity(bytes32) view returns (uint128)'],
  quoter: [`function quoteExactInputSingle(tuple(${POOL_KEY} poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)`,
    'function quoteExactInput(tuple(address exactCurrency,tuple(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 exactAmount) params) returns (uint256 amountOut,uint256 gasEstimate)'],
  v3Quoter: ['function quoteExactInputSingle(tuple(address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160,uint32,uint256)'],
  v3Factory: ['function getPool(address,address,uint24) view returns (address)'],
  v3Pool: ['function liquidity() view returns (uint128)'],
  permit2: ['function allowance(address owner,address token,address spender) view returns (uint160 amount,uint48 expiration,uint48 nonce)'],
  router: ['function execute(bytes commands,bytes[] inputs,uint256 deadline) payable'],
};

// JSON-RPC provider over several endpoints: short timeout, moves to the next endpoint when one fails,
// and starts with whichever endpoint answered first. Some networks can't reach one of the public RPCs.
function multiRpc(ethers, urls) {
  class MultiRpc extends ethers.JsonRpcProvider {
    constructor() { super(urls[0], ELYSIUM.chainId, { staticNetwork: true, batchMaxCount: 4 }); this._rpcUrls = urls; this._rpcAt = 0; }
    async _send(payload) {
      if (this._rpcReady) await this._rpcReady;
      const list = Array.isArray(payload) ? payload : [payload];
      // log queries need the main RPC: the backup caps eth_getLogs at 20k blocks
      const logs = list.some(x => x.method === 'eth_getLogs');
      const start = logs ? 0 : this._rpcAt, n = this._rpcUrls.length, down = this._rpcDown || (this._rpcDown = {});
      // endpoints that timed out in the last minute go last
      const order = [...Array(n).keys()].map(k => (start + k) % n).sort((x, y) => (Date.now() - (down[x] || 0) < 60000) - (Date.now() - (down[y] || 0) < 60000));
      let last, lastOut;
      // log queries only work on the main RPC, which rate-limits bursts: wait and try again a few times
      for (let attempt = 0; attempt < (logs ? 4 : 1); attempt++) {
      if (attempt) { await new Promise(r => setTimeout(r, 700 * attempt)); lastOut = null; }
      for (const i of order) {
        if (lastOut && Date.now() - (down[i] || 0) < 60000) continue; // another endpoint already answered
        try {
          const req = new ethers.FetchRequest(this._rpcUrls[i]);
          req.timeout = 9000; req.body = JSON.stringify(payload); req.setHeader('content-type', 'application/json');
          const res = await req.send(); res.assertOk();
          let out = res.bodyJson; if (!Array.isArray(out)) out = [out];
          // an endpoint refusing the request (not a contract revert) means: try the next endpoint
          const refused = out.some(r => r && r.error && r.error.code !== 3 && !/revert/i.test(r.error.message || ''));
          if (!refused) { if (!logs) this._rpcAt = i; return out; }
          lastOut = out;
        } catch (e) { last = e; down[i] = Date.now(); }
      }
      }
      if (lastOut) return lastOut;
      throw last;
    }
  }
  const p = new MultiRpc();
  if (urls.length > 1 && typeof fetch === 'function') {
    // reads start on the backup RPC (Kinetiq's RPC rate-limits batches); first requests wait (at most 4s) for a quick
    // check that it answers, otherwise they start on whichever endpoint answers first
    p._rpcAt = 1;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
    const probe = (u, i) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body }).then(r => r.json()).then(j => { if (!j.result) throw 0; return i; });
    const pick = probe(urls[1], 1).catch(() => Promise.any(urls.map(probe))).then(i => { p._rpcAt = i; }).catch(() => {});
    p._rpcReady = Promise.race([pick, new Promise(r => setTimeout(r, 4000))]).then(() => { p._rpcReady = null; });
  }
  return p;
}
export const RPCS = [ELYSIUM.rpc, ELYSIUM.rpcBackup];

// Live USD prices from GeckoTerminal's token price endpoint (cheap, allows browser requests). Cached for a minute.
// Market snapshots can be hours old, so pages that show a dollar value for a trade use this instead.
const priceCache = new Map();
export async function livePrices(addrs) {
  const now = Date.now(), out = {}, need = [];
  for (const a of addrs) {
    const k = (a.toLowerCase() === NATIVE ? ELYSIUM.WHYPE : a).toLowerCase();
    const c = priceCache.get(k);
    if (c && now - c[1] < 60000) out[a.toLowerCase()] = c[0]; else if (!need.includes(k)) need.push(k);
  }
  if (need.length && typeof fetch === 'function') {
    try {
      const ctl = typeof AbortController === 'function' ? new AbortController() : null; const t = ctl && setTimeout(() => ctl.abort(), 5000);
      const j = await fetch(`https://api.geckoterminal.com/api/v2/simple/networks/elysium/token_price/${need.slice(0, 30).join(',')}`, { headers: { accept: 'application/json' }, signal: ctl && ctl.signal }).then(r => r.json());
      if (t) clearTimeout(t);
      for (const [k, v] of Object.entries(j?.data?.attributes?.token_prices || {})) if (v != null) priceCache.set(k.toLowerCase(), [Number(v), now]);
    } catch { /* keep whatever we have */ }
  }
  for (const a of addrs) { const k = (a.toLowerCase() === NATIVE ? ELYSIUM.WHYPE : a).toLowerCase(); const c = priceCache.get(k); if (c) out[a.toLowerCase()] = c[0]; }
  return out;
}

// 24h volume for one token across every Elysium pool GeckoTerminal tracks. Cached 2 minutes.
const volCache = new Map();
export async function tokenVolume(addr) {
  const k = (addr.toLowerCase() === NATIVE ? ELYSIUM.WHYPE : addr).toLowerCase(), c = volCache.get(k);
  if (c && Date.now() - c[1] < 120000) return c[0];
  for (let i = 0; i < 3; i++) try {
    if (i) await new Promise(r => setTimeout(r, 2500 * i)); // GeckoTerminal answers 429 when busy
    const ctl = typeof AbortController === 'function' ? new AbortController() : null; const t = ctl && setTimeout(() => ctl.abort(), 6000);
    const j = await fetch(`https://api.geckoterminal.com/api/v2/networks/elysium/tokens/${k}`, { headers: { accept: 'application/json' }, signal: ctl && ctl.signal }).then(r => r.json());
    if (t) clearTimeout(t);
    const v = Number(j?.data?.attributes?.volume_usd?.h24);
    if (Number.isFinite(v)) { volCache.set(k, [v, Date.now()]); return v; }
  } catch { /* fall back to the snapshot */ }
  return c ? c[0] : null;
}

export function createChain(ethers, opts = {}) {
  const provider = opts.provider || multiRpc(ethers, opts.rpcs || (opts.rpc ? [opts.rpc] : RPCS));
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const C = (addr, a) => new ethers.Contract(addr, a, provider);
  const stateView = C(ELYSIUM.STATE_VIEW, ABI.stateView);
  const quoter = C(ELYSIUM.V4_QUOTER, ABI.quoter);
  const v3Quoter = C(ELYSIUM.V3_QUOTER, ABI.v3Quoter);
  const v3Factory = C(ELYSIUM.V3_FACTORY, ABI.v3Factory);
  const permit2 = C(ELYSIUM.PERMIT2, ABI.permit2);
  const routerIface = new ethers.Interface(ABI.router);
  const erc20Iface = new ethers.Interface(ABI.erc20);
  const lc = a => a.toLowerCase();
  // the public RPC sometimes drops a request under load: retry reads a few times
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function retry(fn, fallback, tries = 4) {
    for (let i = 0; i < tries; i++) { try { return await fn(); } catch (e) { if (i === tries - 1) { if (fallback !== undefined) return fallback; throw e; } await sleep(250 * (i + 1)); } }
  }
  const isNative = a => lc(a) === NATIVE;
  const sortPair = (a, b) => (BigInt(a) < BigInt(b) ? [a, b] : [b, a]);

  // ---------------- tokens ----------------
  const tokenCache = new Map();
  const ipfs = u => (u && u.startsWith('ipfs://') ? IPFS_GATEWAY + u.slice(7) : u);
  async function token(address) {
    if (isNative(address)) return { address: NATIVE, symbol: 'HYPE', name: 'Hyperliquid', decimals: 18, native: true };
    const k = lc(address);
    if (tokenCache.has(k)) return tokenCache.get(k);
    const t = C(address, ABI.erc20);
    const code = await retry(() => provider.getCode(address));
    if (code === '0x') throw new Error('No contract at this address on Elysium');
    const [name, symbol, decimals] = await Promise.all([retry(() => t.name(), ''), retry(() => t.symbol(), '?'), retry(() => t.decimals(), 18)]);
    const isClone = code.length === 92 && code.startsWith('0x363d3d373d3d3d363d73');
    const [logo, description, factory] = await Promise.all([retry(() => t.logo(), '', isClone ? 4 : 1), retry(() => t.description(), '', isClone ? 4 : 1), retry(() => t.factory(), null, isClone ? 4 : 1)]);
    const out = { address: ethers.getAddress(address), name, symbol, decimals: Number(decimals), logo: ipfs(logo) || null, description: description || null,
      montra: !!factory && lc(factory) === '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15' };
    tokenCache.set(k, out);
    return out;
  }
  async function balanceOf(address, owner) {
    if (isNative(address)) return provider.getBalance(owner);
    return C(address, ABI.erc20).balanceOf(owner);
  }

  // ---------------- pools ----------------
  const poolId = key => ethers.keccak256(abi.encode(['address', 'address', 'uint24', 'int24', 'address'], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
  function montraKey(tokenAddr, quote = NATIVE) {
    const [c0, c1] = sortPair(quote, tokenAddr);
    return { currency0: c0, currency1: c1, fee: MONTRA_FEE, tickSpacing: MONTRA_TICK_SPACING, hooks: ELYSIUM.MONTRA_HOOK };
  }
  async function v4Live(key) {
    const id = poolId(key);
    const [s, liq] = await Promise.all([retry(() => stateView.getSlot0(id)), retry(() => stateView.getLiquidity(id))]);
    return s.sqrtPriceX96 > 0n ? { id, key, sqrtPriceX96: s.sqrtPriceX96, tick: Number(s.tick), lpFee: Number(s.lpFee), liquidity: liq } : null;
  }
  // Resolve a v4 pool id to its PoolKey from the PoolManager's Initialize event.
  const keyCache = new Map();
  // the HYPE/KNTQ hub pool, so KNTQ routes work even when log queries fail
  keyCache.set('0xf9b8a9101438145d62c9f03156b203c6c573931167e2d36f9061a32575706c8a', { currency0: '0x0000000000000000000000000000000000000000', currency1: '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0', fee: 3000, tickSpacing: 60, hooks: '0x0000000000000000000000000000000000000000' });
  const INIT_TOPIC = ethers.id('Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)');
  async function keyById(id) {
    if (keyCache.has(id)) return keyCache.get(id);
    // pool keys never change: keep them in the browser so the next visit skips the log query
    try { const c = globalThis.localStorage && localStorage.getItem('elyora.key.' + id); if (c) { const k = JSON.parse(c); keyCache.set(id, k); return k; } } catch { }
    const logs = await retry(() => provider.send('eth_getLogs', [{ address: ELYSIUM.POOL_MANAGER, topics: [INIT_TOPIC, id], fromBlock: '0x' + ELYSIUM.POOL_MANAGER_BLOCK.toString(16), toBlock: 'latest' }]));
    if (!logs.length) return null;
    const l = logs[0];
    const [fee, tickSpacing, hooks] = abi.decode(['uint24', 'int24', 'address', 'uint160', 'int24'], l.data);
    const key = { currency0: ethers.getAddress('0x' + l.topics[2].slice(26)), currency1: ethers.getAddress('0x' + l.topics[3].slice(26)), fee: Number(fee), tickSpacing: Number(tickSpacing), hooks };
    keyCache.set(id, key);
    try { globalThis.localStorage && localStorage.setItem('elyora.key.' + id, JSON.stringify(key)); } catch { }
    return key;
  }
  // Every v4 pool a token is in, from the PoolManager's Initialize events (the token is an indexed topic). Cached in the browser
  // and extended from the last block read, so a repeat visit only reads new blocks.
  const poolsOfCache = new Map();
  function keyFromInit(l) {
    const [fee, tickSpacing, hooks] = abi.decode(['uint24', 'int24', 'address', 'uint160', 'int24'], l.data);
    return { currency0: ethers.getAddress('0x' + l.topics[2].slice(26)), currency1: ethers.getAddress('0x' + l.topics[3].slice(26)), fee: Number(fee), tickSpacing: Number(tickSpacing), hooks };
  }
  // poolKeysOf(token): every pool with that token. poolKeysOf(a, b): only pools of that pair (one query, for busy tokens like HYPE)
  async function poolKeysOf(tokenAddr, other = null) {
    const t = lc(tokenAddr); if (isNative(t) && !other) return [];
    const pair = other ? sortPair(t, lc(other)).map(lc) : null, ck = pair ? pair.join('.') : t;
    if (poolsOfCache.has(ck)) return poolsOfCache.get(ck);
    const job = (async () => {
      let saved = null;
      try { saved = JSON.parse(globalThis.localStorage && localStorage.getItem('elyora.pools.' + ck)); } catch { }
      const keys = saved ? saved.keys : [], from = saved ? saved.block + 1 : ELYSIUM.POOL_MANAGER_BLOCK;
      const head = await retry(() => provider.getBlockNumber());
      if (from <= head) {
        const pad = x => ethers.zeroPadValue(x, 32);
        const q = topics => retry(() => provider.send('eth_getLogs', [{ address: ELYSIUM.POOL_MANAGER, topics, fromBlock: '0x' + from.toString(16), toBlock: '0x' + head.toString(16) }]));
        const logs = pair ? await q([INIT_TOPIC, null, pad(pair[0]), pad(pair[1])]) : (await Promise.all([q([INIT_TOPIC, null, pad(t)]), q([INIT_TOPIC, null, null, pad(t)])])).flat();
        for (const l of logs) { const k = keyFromInit(l); keyCache.set(l.topics[1], k); keys.push(k); }
        try { globalThis.localStorage && localStorage.setItem('elyora.pools.' + ck, JSON.stringify({ block: head, keys })); } catch { }
      }
      return keys;
    })();
    poolsOfCache.set(ck, job);
    job.catch(() => poolsOfCache.delete(ck));
    return job;
  }
  // Every Elyora Pool: Initialize events since ELYORA_START_BLOCK with an Elyora key. Cached and extended like poolKeysOf.
  let elyoraJob = null;
  function elyoraPools() {
    if (elyoraJob) return elyoraJob;
    elyoraJob = (async () => {
      let saved = null;
      try { saved = JSON.parse(globalThis.localStorage && localStorage.getItem('elyora.elypools')); } catch { }
      const out = saved ? saved.list : [], from = saved ? saved.block + 1 : ELYORA_START_BLOCK;
      const head = await retry(() => provider.getBlockNumber());
      const ranges = from <= head ? [[from, head]] : [];
      let n = 0;
      while (ranges.length) {
        const [a, b] = ranges.shift();
        try {
          const logs = await provider.send('eth_getLogs', [{ address: ELYSIUM.POOL_MANAGER, topics: [INIT_TOPIC], fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) }]);
          for (const l of logs) { const k = keyFromInit(l); if (isElyoraKey(k)) { keyCache.set(l.topics[1], k); out.push({ id: l.topics[1], key: k, block: parseInt(l.blockNumber, 16) }); } }
        } catch (e) {
          // too many results or too wide a range: split it
          if (++n > 200 || b - a < 10) throw e;
          const m = Math.floor((a + b) / 2); ranges.unshift([a, m], [m + 1, b]);
        }
      }
      try { globalThis.localStorage && localStorage.setItem('elyora.elypools', JSON.stringify({ block: head, list: out })); } catch { }
      return out;
    })();
    elyoraJob.catch(() => { elyoraJob = null; });
    return elyoraJob;
  }
  // All v4 pools that pair `tokenAddr` with native HYPE or WHYPE: Montra's pool plus any extra pool ids passed in (e.g. from GeckoTerminal).
  async function v4PoolsFor(tokenAddr, extraIds = []) {
    const keys = [montraKey(tokenAddr, NATIVE)];
    for (const id of extraIds) { try { const k = await keyById(id); if (k) keys.push(k); } catch { /* ignore */ } }
    const seen = new Set(), out = [];
    for (const k of keys) {
      const id = poolId(k); if (seen.has(id)) continue; seen.add(id);
      const live = await v4Live(k).catch(() => null);
      if (live && live.liquidity > 0n) out.push(live);
    }
    return out;
  }
  async function v3PoolsFor(a, b) {
    const A = isNative(a) ? ELYSIUM.WHYPE : a, B = isNative(b) ? ELYSIUM.WHYPE : b;
    const out = [];
    await Promise.all([100, 500, 3000, 10000].map(async fee => {
      const p = await retry(() => v3Factory.getPool(A, B, fee), ethers.ZeroAddress);
      if (p === ethers.ZeroAddress) return;
      const liq = await retry(() => C(p, ABI.v3Pool).liquidity(), 0n);
      if (liq > 0n) out.push({ address: p, fee, liquidity: liq, tokenIn: A, tokenOut: B });
    }));
    return out;
  }

  // ---------------- quotes ----------------
  async function quoteV4Single(key, zeroForOne, amountIn) {
    const r = await quoter.quoteExactInputSingle.staticCall({ poolKey: key, zeroForOne, exactAmount: amountIn, hookData: '0x' });
    return r.amountOut;
  }
  async function quoteV4Path(currencyIn, path, amountIn) {
    const r = await quoter.quoteExactInput.staticCall({ exactCurrency: currencyIn, path, exactAmount: amountIn });
    return r.amountOut;
  }
  async function quoteV3(tokenIn, tokenOut, fee, amountIn) {
    const r = await v3Quoter.quoteExactInputSingle.staticCall({ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0 });
    return r.amountOut;
  }
  const pathKey = (key, intermediate) => ({ intermediateCurrency: intermediate, fee: key.fee, tickSpacing: key.tickSpacing, hooks: key.hooks, hookData: '0x' });

  // Quote assets Montra pairs launches against, and well-known pools that connect them.
  const KNTQ = '0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0', MONTRA = '0x063f7cc5339f92a5fd7baf3d22233044fda1f327';
  const HUBS = [NATIVE, KNTQ, MONTRA];
  const HUB_POOL_IDS = ['0xf9b8a9101438145d62c9f03156b203c6c573931167e2d36f9061a32575706c8a']; // HYPE (native) / KNTQ, Uniswap v4 0.3%

  // Live v4 pools touching `tokenAddr`: its Montra pool against each hub, plus any known pool ids.
  async function v4PoolsAround(tokenAddr, extraIds = [], others = []) {
    const keys = HUBS.filter(h => lc(h) !== lc(tokenAddr)).map(h => montraKey(tokenAddr, h));
    for (const id of extraIds) { const k = await keyById(id).catch(() => null); if (k) keys.push(k); }
    // plus every pool of this token found on chain whose other side is a hub or the other end of the trade (Elyora Pools included)
    const near = [...new Set([...HUBS, ...others].map(lc))].filter(o => o !== lc(tokenAddr));
    const usable = k => lc(k.hooks) === NATIVE || lc(k.hooks) === lc(ELYSIUM.MONTRA_HOOK);
    const found = HUBS.some(h => lc(h) === lc(tokenAddr))
      ? (await Promise.all(near.map(o => poolKeysOf(tokenAddr, o).catch(() => [])))).flat()
      : (await poolKeysOf(tokenAddr).catch(() => [])).filter(k => near.includes(lc(lc(k.currency0) === lc(tokenAddr) ? k.currency1 : k.currency0)));
    for (const k of found) if (usable(k)) keys.push(k);
    const seen = new Set(), live = [];
    await Promise.all(keys.map(async k => {
      const id = poolId(k); if (seen.has(id)) return; seen.add(id);
      const p = await v4Live(k).catch(() => null);
      if (p && p.liquidity > 0n) live.push(p);
    }));
    return live;
  }

  // Every route we can execute in one Universal Router call, quoted on chain. Best first.
  async function routes(from, to, amountIn, hints = {}) {
    if (lc(from) === lc(to)) return [];
    const out = [];
    const tryAdd = async (r, fn) => { for (let i = 0; i < 2; i++) { try { r.amountOut = await fn(); if (r.amountOut > 0n) out.push(r); return; } catch (e) { if (opts.debug) console.log('route failed', r.kind, e.shortMessage || e.message); } } };
    // 1. collect v4 pools around both tokens and the hubs
    const ends = [from, to].filter(x => !isNative(x));
    const groups = await Promise.all([
      ...ends.map(x => v4PoolsAround(x, hints[lc(x)] || [], [from, to].filter(y => lc(y) !== lc(x)))),
      v4PoolsAround(MONTRA, []),
      Promise.all(HUB_POOL_IDS.map(id => keyById(id).then(k => k && v4Live(k)).catch(() => null))).then(a => a.filter(Boolean)),
    ]);
    const pools = new Map();
    for (const g of groups) for (const p of g) if (p && p.liquidity > 0n) pools.set(p.id, p);
    const edges = [...pools.values()];
    // 2. enumerate paths of up to 3 hops
    const paths = [];
    const walk = (cur, path, used) => {
      if (path.length > 3) return;
      if (path.length && lc(cur) === lc(to)) { paths.push(path); return; }
      for (const p of edges) {
        if (used.has(p.id)) continue;
        const c0 = lc(p.key.currency0), c1 = lc(p.key.currency1);
        if (c0 !== lc(cur) && c1 !== lc(cur)) continue;
        const next = c0 === lc(cur) ? p.key.currency1 : p.key.currency0;
        if (path.some(h => lc(h.currencyIn) === lc(next)) || lc(next) === lc(from)) continue;
        walk(next, [...path, { pool: p, currencyIn: cur, currencyOut: next, zeroForOne: c0 === lc(cur) }], new Set([...used, p.id]));
      }
    };
    walk(from, [], new Set());
    paths.sort((a, b) => a.length - b.length);
    const jobs = paths.slice(0, 16).map(hops => {
      if (hops.length === 1) {
        const h = hops[0];
        return tryAdd({ kind: 'v4', hops }, () => quoteV4Single(h.pool.key, h.zeroForOne, amountIn));
      }
      const path = hops.map(h => pathKey(h.pool.key, h.currencyOut));
      return tryAdd({ kind: 'v4path', hops, path }, () => quoteV4Path(from, path, amountIn));
    });
    // 3. Uniswap v3 direct pools
    for (const p of await v3PoolsFor(from, to)) jobs.push(tryAdd({ kind: 'v3', hops: [{ pool: p, currencyIn: from, currencyOut: to }] }, () => quoteV3(p.tokenIn, p.tokenOut, p.fee, amountIn)));
    await Promise.all(jobs);
    out.sort((m, n) => (n.amountOut > m.amountOut ? 1 : n.amountOut < m.amountOut ? -1 : 0));
    for (const r of out) r.elyora = r.kind !== 'v3' && r.hops.some(h => isElyoraKey(h.pool.key));
    // Elyora Pools win ties: a route through one goes first when it pays at least 99.99% of the best route
    const e = out.findIndex(r => r.elyora);
    if (e > 0 && out[e].amountOut * 10000n >= out[0].amountOut * 9999n) out.unshift(out.splice(e, 1)[0]);
    return out;
  }

  // ---------------- Universal Router calldata ----------------
  const encPermitSingle = (permit, signature) => abi.encode(
    ['tuple(tuple(address token,uint160 amount,uint48 expiration,uint48 nonce) details,address spender,uint256 sigDeadline)', 'bytes'], [permit, signature]);
  function buildSwap(route, amountIn, minOut, { permit = null, signature = null, deadline } = {}) {
    const cmds = [], inputs = [];
    const from = route.hops[0].currencyIn, to = route.hops[route.hops.length - 1].currencyOut;
    if (permit) { cmds.push(CMD.PERMIT2_PERMIT); inputs.push(encPermitSingle(permit, signature)); }
    let value = 0n;
    if (route.kind === 'v4' || route.kind === 'v4path') {
      let actions, params;
      if (route.kind === 'v4') {
        const h = route.hops[0];
        actions = [ACT.SWAP_EXACT_IN_SINGLE, ACT.SETTLE_ALL, ACT.TAKE_ALL];
        // Universal Router 2.1.x uses the current v4-periphery structs, which carry minHopPriceX36 (0 = no per-hop price check)
        params = [abi.encode([`tuple(${POOL_KEY} poolKey,bool zeroForOne,uint128 amountIn,uint128 amountOutMinimum,uint256 minHopPriceX36,bytes hookData)`], [{ poolKey: h.pool.key, zeroForOne: h.zeroForOne, amountIn, amountOutMinimum: minOut, minHopPriceX36: 0n, hookData: '0x' }])];
      } else {
        actions = [ACT.SWAP_EXACT_IN, ACT.SETTLE_ALL, ACT.TAKE_ALL];
        params = [abi.encode(['tuple(address currencyIn,tuple(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint256[] minHopPriceX36,uint128 amountIn,uint128 amountOutMinimum)'], [{ currencyIn: from, path: route.path, minHopPriceX36: [], amountIn, amountOutMinimum: minOut }])];
      }
      params.push(abi.encode(['address', 'uint256'], [from, amountIn]));
      params.push(abi.encode(['address', 'uint256'], [to, minOut]));
      cmds.push(CMD.V4_SWAP);
      inputs.push(abi.encode(['bytes', 'bytes[]'], [ethers.hexlify(Uint8Array.from(actions)), params]));
      if (isNative(from)) value = amountIn;
    } else if (route.kind === 'v3') {
      const h = route.hops[0], p = h.pool;
      const path = ethers.solidityPacked(['address', 'uint24', 'address'], [p.tokenIn, p.fee, p.tokenOut]);
      if (isNative(from)) { cmds.push(CMD.WRAP_ETH); inputs.push(abi.encode(['address', 'uint256'], [ADDRESS_THIS, amountIn])); value = amountIn; }
      const recipient = isNative(to) ? ADDRESS_THIS : MSG_SENDER;
      cmds.push(CMD.V3_SWAP_EXACT_IN);
      inputs.push(abi.encode(['address', 'uint256', 'uint256', 'bytes', 'bool'], [recipient, amountIn, minOut, path, !isNative(from)]));
      if (isNative(to)) { cmds.push(CMD.UNWRAP_WETH); inputs.push(abi.encode(['address', 'uint256'], [MSG_SENDER, minOut])); }
    }
    const dl = deadline || Math.floor(Date.now() / 1000) + 20 * 60;
    const data = routerIface.encodeFunctionData('execute', [ethers.hexlify(Uint8Array.from(cmds)), inputs, dl]);
    return { to: ELYSIUM.UNIVERSAL_ROUTER, data, value };
  }

  // ---------------- approvals (exact amounts) ----------------
  async function approvalState(tokenAddr, owner, amount) {
    if (isNative(tokenAddr)) return { needsErc20: false, needsPermit: false };
    const [erc, p2] = await Promise.all([C(tokenAddr, ABI.erc20).allowance(owner, ELYSIUM.PERMIT2), permit2.allowance(owner, tokenAddr, ELYSIUM.UNIVERSAL_ROUTER)]);
    const now = Math.floor(Date.now() / 1000);
    return { needsErc20: erc < amount, needsPermit: p2.amount < amount || Number(p2.expiration) < now + 60, nonce: Number(p2.nonce) };
  }
  const erc20ApproveTx = (tokenAddr, amount) => ({ to: tokenAddr, data: erc20Iface.encodeFunctionData('approve', [ELYSIUM.PERMIT2, amount]), value: 0n });
  function permitTypedData(tokenAddr, amount, nonce) {
    const now = Math.floor(Date.now() / 1000);
    const permit = { details: { token: tokenAddr, amount, expiration: now + 30 * 60, nonce }, spender: ELYSIUM.UNIVERSAL_ROUTER, sigDeadline: BigInt(now + 30 * 60) };
    const domain = { name: 'Permit2', chainId: ELYSIUM.chainId, verifyingContract: ELYSIUM.PERMIT2 };
    const types = { PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }],
      PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }] };
    return { permit, domain, types };
  }

  return { provider, token, balanceOf, poolId, poolKeysOf, elyoraPools, montraKey, v4Live, keyById, v4PoolsFor, v4PoolsAround, v3PoolsFor, quoteV4Single, quoteV4Path, quoteV3, routes, buildSwap, approvalState, erc20ApproveTx, permitTypedData, isNative };
}
