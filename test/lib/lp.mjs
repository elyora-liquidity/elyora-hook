// Elyora LP engine on top of Uniswap v4's PositionManager: pool creation, shaped ranges, positions, fees, withdrawals.
// Same pattern as chain.mjs: pass in ethers and a chain created by createChain().
import { ELYSIUM, NATIVE, ELYORA_TIERS } from './chain.mjs';

const Q96 = 1n << 96n, Q128 = 1n << 128n, MAX256 = (1n << 256n) - 1n;
const MIN_TICK = -887272, MAX_TICK = 887272;
const A = { INCREASE: 0x00, DECREASE: 0x01, MINT: 0x02, BURN: 0x03, SETTLE_PAIR: 0x0d, TAKE: 0x0e, TAKE_PAIR: 0x11, SWEEP: 0x14 };
// Limit orders: Elyora takes 1% of what an order bought, when it is closed through Elyora. Fees the order earned while filling stay with the owner.
export const ORDER_FEE_BPS = 100n;
export const FEE_TO = '0x710E3b690eBc703A166e4754783C49937F4F4121'; // Elyora team wallet
export const isOrderRange = p => p.tickUpper - p.tickLower === Number(p.key.tickSpacing);
const POOL_KEY = 'tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)';
const PM_ABI = [
  `function getPoolAndPositionInfo(uint256 tokenId) view returns (${POOL_KEY} poolKey, uint256 info)`,
  'function getPositionLiquidity(uint256 tokenId) view returns (uint128)',
  'function ownerOf(uint256) view returns (address)',
  `function initializePool(${POOL_KEY} key, uint160 sqrtPriceX96) payable returns (int24)`,
  'function modifyLiquidities(bytes unlockData, uint256 deadline) payable',
  'function multicall(bytes[] data) payable returns (bytes[])',
  'function permit(address owner, tuple(tuple(address token,uint160 amount,uint48 expiration,uint48 nonce) details,address spender,uint256 sigDeadline) permitSingle, bytes signature) payable returns (bytes)',
  'function permitBatch(address owner, tuple(tuple(address token,uint160 amount,uint48 expiration,uint48 nonce)[] details,address spender,uint256 sigDeadline) _permitBatch, bytes signature) payable returns (bytes)',
];
const SV_ABI = [
  'function getFeeGrowthInside(bytes32 poolId,int24 tickLower,int24 tickUpper) view returns (uint256,uint256)',
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getPositionInfo(bytes32 poolId,address owner,int24 tickLower,int24 tickUpper,bytes32 salt) view returns (uint128 liquidity,uint256 feeGrowthInside0LastX128,uint256 feeGrowthInside1LastX128)',
];
// Elyora pools: hookless Uniswap v4 pools with Elyora's tick spacings (see ELYORA_TIERS in chain.mjs)
export const FEE_TIERS = ELYORA_TIERS;

// ---------------- Uniswap TickMath / LiquidityAmounts, ported to BigInt ----------------
const RATIOS = [
  [0x2, 0xfff97272373d413259a46990580e213an], [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn], [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10, 0xffcb9843d60f6159c9db58835c926644n], [0x20, 0xff973b41fa98c081472e6896dfb254c0n], [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80, 0xfe5dee046a99a2a811c461f1969c3053n], [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n], [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400, 0xf3392b0822b70005940c7a398e4b70f3n], [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n], [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n], [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n], [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n], [0x20000, 0x5d6af8dedb81196699c329225ee604n], [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000, 0x48a170391f7dc42444e8fa2n],
];
export function sqrtPriceAtTick(tick) {
  const abs = Math.abs(tick);
  if (abs > MAX_TICK) throw new Error('tick out of range');
  let r = (abs & 1) ? 0xfffcb933bd6fad37aa2d162d1a594001n : 1n << 128n;
  for (const [bit, m] of RATIOS) if (abs & bit) r = (r * m) >> 128n;
  if (tick > 0) r = MAX256 / r;
  return (r >> 32n) + (r % (1n << 32n) === 0n ? 0n : 1n);
}
const liq0 = (a, b, x) => { if (a > b) [a, b] = [b, a]; return (x * ((a * b) / Q96)) / (b - a); };
const liq1 = (a, b, y) => { if (a > b) [a, b] = [b, a]; return (y * Q96) / (b - a); };
export function liquidityForAmounts(p, a, b, x, y) {
  if (a > b) [a, b] = [b, a];
  if (p <= a) return liq0(a, b, x);
  if (p < b) { const l0 = liq0(p, b, x), l1 = liq1(a, p, y); return l0 < l1 ? l0 : l1; }
  return liq1(a, b, y);
}
const divUp = (n, d) => (n + d - 1n) / d;
export function amountsForLiquidity(p, a, b, L, roundUp = false) {
  if (a > b) [a, b] = [b, a];
  const a0 = (lo, hi) => (roundUp ? divUp(divUp(L * Q96 * (hi - lo), hi), lo) : (L * Q96 * (hi - lo)) / hi / lo);
  const a1 = (lo, hi) => (roundUp ? divUp(L * (hi - lo), Q96) : (L * (hi - lo)) / Q96);
  if (p <= a) return [a0(a, b), 0n];
  if (p < b) return [a0(p, b), a1(a, p)];
  return [0n, a1(a, b)];
}
const floorTo = (t, s) => Math.floor(t / s) * s;
// pool price (amount1 per amount0, raw units) -> tick
const tickOfPrice = price => Math.floor(Math.log(price) / Math.log(1.0001));

// ---------------- shapes ----------------
// Weights for k bins from the lower edge of the token price range to the upper edge.
export function shapeWeights(shape, k) {
  const out = [];
  for (let i = 0; i < k; i++) {
    const x = k === 1 ? 0 : (i / (k - 1)) * 2 - 1, a = Math.abs(x);
    let w = 1;
    if (shape === 'curve') w = Math.exp(-(x * x) / 0.25);
    else if (shape === 'bidask') w = 0.25 + a * a;
    else if (shape === 'bid') w = 0.3 + (1 - (x + 1) / 2) * 1.2;   // more liquidity further below the price
    else if (shape === 'ask') w = 0.3 + ((x + 1) / 2) * 1.2;       // more liquidity further above the price
    out.push(w);
  }
  const s = out.reduce((p, c) => p + c, 0);
  return out.map(w => w / s);
}

export function createLP(ethers, chain) {
  const P = chain.provider;
  const abi = ethers.AbiCoder.defaultAbiCoder();
  const pm = new ethers.Contract(ELYSIUM.POSITION_MANAGER, PM_ABI, P);
  const pmI = new ethers.Interface(PM_ABI);
  const sv = new ethers.Contract(ELYSIUM.STATE_VIEW, SV_ABI, P);
  const lc = a => a.toLowerCase();
  const isNative = a => lc(a) === NATIVE;
  const sortPair = (a, b) => (BigInt(a) < BigInt(b) ? [a, b] : [b, a]);
  const retry = async (fn, tries = 4) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= tries - 1) throw e; await new Promise(r => setTimeout(r, 250 * (i + 1))); } } };

  function keyFor(token, quote, tier) {
    const [c0, c1] = sortPair(quote, token);
    return { currency0: c0, currency1: c1, fee: tier.fee, tickSpacing: tier.tickSpacing, hooks: NATIVE };
  }
  async function poolState(key) {
    const live = await chain.v4Live(key).catch(() => null);
    return live || { id: chain.poolId(key), key, sqrtPriceX96: 0n, liquidity: 0n, tick: null };
  }
  // market price of `token` in `quote` (both raw units), from the best on-chain route of a small trade
  async function marketPrice(token, quote, tokenDecimals, quoteDecimals) {
    const probe = 10n ** BigInt(Math.max(0, quoteDecimals - 3)); // 0.001 quote
    const rs = await chain.routes(quote, token, probe);
    if (!rs.length) return null;
    return Number(rs[0].amountOut) / Number(probe); // token raw per quote raw
  }

  /**
   * Plan a shaped deposit.
   * token/quote: addresses. key: pool key. sqrtP: current (or initial) sqrt price. range: [lowMult, highMult] on the TOKEN's price
   * (e.g. [0.5, 2] = -50% .. +100%). shape: spot|curve|bidask|bid|ask|full. amount: { side: 'quote'|'token', value: bigint } the user typed.
   */
  function plan({ key, token, sqrtP, range, shape, amount, bins = 5 }) {
    const tokenIs1 = lc(key.currency1) === lc(token);
    const ts = key.tickSpacing;
    const curTick = Math.floor(Math.log(Number(sqrtP) / Number(Q96)) * 2 / Math.log(1.0001));
    // token price multiplier m -> pool price multiplier (pool price = c1 per c0)
    const tickAtMult = m => curTick + Math.round(Math.log(tokenIs1 ? 1 / m : m) / Math.log(1.0001));
    let lo, hi;
    if (shape === 'full') { lo = Math.ceil(MIN_TICK / ts) * ts; hi = floorTo(MAX_TICK, ts); bins = 1; }
    else {
      const t1 = tickAtMult(range[0]), t2 = tickAtMult(range[1]);
      lo = floorTo(Math.min(t1, t2), ts); hi = floorTo(Math.max(t1, t2), ts) + ts;
      if (shape === 'bid' || shape === 'ask') {
        // one-sided: keep the whole range strictly on one side of the current tick
        const above = (shape === 'bid') === tokenIs1; // quote-only ranges sit above the tick when the token is currency1
        if (above) lo = Math.max(lo, floorTo(curTick, ts) + ts); else hi = Math.min(hi, floorTo(curTick, ts));
      }
      if (hi - lo < ts) hi = lo + ts;
    }
    if (shape === 'spot') bins = 1;
    const n = Math.max(1, Math.min(bins, Math.floor((hi - lo) / ts)));
    const step = Math.floor((hi - lo) / ts / n) * ts;
    const ranges = [];
    for (let i = 0; i < n; i++) { const a = lo + i * step, b = i === n - 1 ? hi : lo + (i + 1) * step; ranges.push([a, b]); }
    // weights run from low token price to high token price; ticks run the other way when the token is currency1
    let w = shapeWeights(shape === 'full' ? 'spot' : shape, n);
    if (tokenIs1) w = w.slice().reverse();
    // amounts per unit of liquidity scale, then scale to the user's amount
    const unit = 10n ** 24n;
    const per = ranges.map(([a, b], i) => {
      const L = BigInt(Math.max(1, Math.round(w[i] * 1e6))) * unit;
      return { a, b, L, amts: amountsForLiquidity(sqrtP, sqrtPriceAtTick(a), sqrtPriceAtTick(b), L, true) };
    });
    const sum = [per.reduce((s, x) => s + x.amts[0], 0n), per.reduce((s, x) => s + x.amts[1], 0n)];
    const sideIdx = (amount.side === 'token') === tokenIs1 ? 1 : 0; // which currency the user typed
    if (sum[sideIdx] === 0n) return { error: amount.side === 'token' ? 'This range only takes the quote asset. Enter an amount on that side.' : 'This range only takes the token. Enter an amount on that side.', ranges, sideNeeded: 1 - sideIdx };
    const positions = per.map(x => {
      const L = (x.L * amount.value) / sum[sideIdx];
      const amts = amountsForLiquidity(sqrtP, sqrtPriceAtTick(x.a), sqrtPriceAtTick(x.b), L, true);
      return { tickLower: x.a, tickUpper: x.b, liquidity: L, amount0: amts[0], amount1: amts[1] };
    }).filter(p => p.liquidity > 0n);
    const total0 = positions.reduce((s, p) => s + p.amount0, 0n), total1 = positions.reduce((s, p) => s + p.amount1, 0n);
    return { positions, total0, total1, tickLower: lo, tickUpper: hi, currentTick: curTick, tokenIs1 };
  }

  const deadline = () => Math.floor(Date.now() / 1000) + 20 * 60;
  const enc = (actions, params) => abi.encode(['bytes', 'bytes[]'], [ethers.hexlify(Uint8Array.from(actions)), params]);
  const withSlip = (x, bps = 100) => x + (x * BigInt(bps)) / 10000n + 1n;

  /** Build one transaction (PositionManager.multicall) that optionally permits, initializes the pool, mints every bin and refunds native dust. */
  function buildMint({ key, plan: pl, owner, initSqrtPrice = null, permit = null, slipBps = 100 }) {
    const calls = [];
    if (permit) calls.push(permit.batch
      ? pmI.encodeFunctionData('permitBatch', [owner, permit.data, permit.signature])
      : pmI.encodeFunctionData('permit', [owner, permit.data, permit.signature]));
    if (initSqrtPrice) calls.push(pmI.encodeFunctionData('initializePool', [key, initSqrtPrice]));
    const actions = [], params = [];
    for (const p of pl.positions) {
      actions.push(A.MINT);
      params.push(abi.encode([POOL_KEY, 'int24', 'int24', 'uint256', 'uint128', 'uint128', 'address', 'bytes'],
        [key, p.tickLower, p.tickUpper, p.liquidity, withSlip(p.amount0, slipBps), withSlip(p.amount1, slipBps), owner, '0x']));
    }
    actions.push(A.SETTLE_PAIR); params.push(abi.encode(['address', 'address'], [key.currency0, key.currency1]));
    if (isNative(key.currency0)) { actions.push(A.SWEEP); params.push(abi.encode(['address', 'address'], [NATIVE, owner])); }
    calls.push(pmI.encodeFunctionData('modifyLiquidities', [enc(actions, params), deadline()]));
    const value = isNative(key.currency0) ? withSlip(pl.total0, slipBps) : 0n;
    return { to: ELYSIUM.POSITION_MANAGER, data: pmI.encodeFunctionData('multicall', [calls]), value };
  }
  // Collect / withdraw for one position or for every range of a shape (same pool), in a single transaction.
  function buildCollectMany(list, owner) {
    const actions = [], params = [];
    for (const pos of list) { actions.push(A.DECREASE); params.push(abi.encode(['uint256', 'uint256', 'uint128', 'uint128', 'bytes'], [pos.tokenId, 0n, 0n, 0n, '0x'])); }
    actions.push(A.TAKE_PAIR); params.push(abi.encode(['address', 'address', 'address'], [list[0].key.currency0, list[0].key.currency1, owner]));
    return { to: ELYSIUM.POSITION_MANAGER, data: pmI.encodeFunctionData('modifyLiquidities', [enc(actions, params), deadline()]), value: 0n };
  }
  // fee: { currency, amount, to } is taken out of the withdrawn tokens before the rest goes to the owner (limit order closes)
  function buildRemoveMany(list, owner, pct, slipBps = 100, fee = null) {
    const actions = [], params = [], full = pct >= 100;
    for (const pos of list) {
      if (!(pos.liquidity > 0n)) continue;
      const L = (pos.liquidity * BigInt(Math.round(pct * 100))) / 10000n;
      const min = x => (x * L / pos.liquidity) * BigInt(10000 - slipBps) / 10000n;
      if (full) { actions.push(A.BURN); params.push(abi.encode(['uint256', 'uint128', 'uint128', 'bytes'], [pos.tokenId, min(pos.amount0), min(pos.amount1), '0x'])); }
      else { actions.push(A.DECREASE); params.push(abi.encode(['uint256', 'uint256', 'uint128', 'uint128', 'bytes'], [pos.tokenId, L, min(pos.amount0), min(pos.amount1), '0x'])); }
    }
    if (fee && fee.amount > 0n) { actions.push(A.TAKE); params.push(abi.encode(['address', 'address', 'uint256'], [fee.currency, fee.to, fee.amount])); }
    actions.push(A.TAKE_PAIR); params.push(abi.encode(['address', 'address', 'address'], [list[0].key.currency0, list[0].key.currency1, owner]));
    return { to: ELYSIUM.POSITION_MANAGER, data: pmI.encodeFunctionData('modifyLiquidities', [enc(actions, params), deadline()]), value: 0n };
  }
  // ---------------- limit orders ----------------
  // One bin (one tick spacing) around the target, holding only the deposited asset, so it fills as the price crosses it
  // and earns fees while it does. targetPoolPrice: pool price (currency1 per currency0, raw units) at the target.
  function orderPlan({ key, token, sqrtP, targetPoolPrice, deposit, value }) {
    const ts = Number(key.tickSpacing), tokenIs1 = lc(key.currency1) === lc(token);
    const curTick = Math.floor(Math.log(Number(sqrtP) / Number(Q96)) * 2 / Math.log(1.0001));
    if (!(targetPoolPrice > 0) || !isFinite(targetPoolPrice)) return { error: 'Set a target.' };
    const t = Math.floor(Math.log(targetPoolPrice) / Math.log(1.0001));
    const lo = floorTo(t, ts), hi = lo + ts;
    if (lo < MIN_TICK || hi > MAX_TICK) return { error: 'That target is out of range.' };
    const dep0 = lc(deposit) === lc(key.currency0);
    // an order holding currency0 must sit above the current tick, one holding currency1 below it
    if (dep0 ? !(lo > curTick) : !(hi <= curTick)) return { error: 'past', tokenIs1 };
    const sa = sqrtPriceAtTick(lo), sb = sqrtPriceAtTick(hi);
    const L = dep0 ? liquidityForAmounts(sa, sa, sb, value, 0n) : liquidityForAmounts(sb, sa, sb, 0n, value);
    if (L <= 0n) return { error: 'Amount too small.' };
    const [a0, a1] = amountsForLiquidity(sqrtP, sa, sb, L, true);
    return { positions: [{ tickLower: lo, tickUpper: hi, liquidity: L, amount0: a0, amount1: a1 }], total0: a0, total1: a1, tickLower: lo, tickUpper: hi, currentTick: curTick, tokenIs1, order: true };
  }
  // what a position held when it was minted (for PnL against holding, and to tell a buy order from a sell order).
  // Amounts are for the position's liquidity now, at the price of the mint block. Cached in the browser.
  async function entryOf(pos) {
    const ck = 'elyora.entry.' + pos.tokenId;
    try { const c = globalThis.localStorage && JSON.parse(localStorage.getItem(ck)); if (c && c.L === pos.liquidity.toString()) return { ...c, amount0: BigInt(c.amount0), amount1: BigInt(c.amount1) }; } catch { }
    const idTopic = ethers.zeroPadValue(ethers.toBeHex(pos.tokenId), 32);
    const logs = await retry(() => P.send('eth_getLogs', [{ address: ELYSIUM.POSITION_MANAGER, topics: [TRANSFER, ethers.ZeroHash, null, idTopic], fromBlock: '0x' + ELYSIUM.POOL_MANAGER_BLOCK.toString(16), toBlock: 'latest' }]));
    if (!logs.length) return null;
    const block = parseInt(logs[0].blockNumber, 16);
    const slot = await retry(() => sv.getSlot0(pos.poolId, { blockTag: block }));
    const [amount0, amount1] = amountsForLiquidity(slot.sqrtPriceX96, sqrtPriceAtTick(pos.tickLower), sqrtPriceAtTick(pos.tickUpper), pos.liquidity);
    const out = { block, L: pos.liquidity.toString(), tick: Number(slot.tick), amount0, amount1 };
    try { globalThis.localStorage && localStorage.setItem(ck, JSON.stringify({ ...out, amount0: amount0.toString(), amount1: amount1.toString() })); } catch { }
    return out;
  }
  // a one-bin position that held a single asset when minted: which side it is and how much has filled
  function orderInfo(pos, entry) {
    if (!entry || !isOrderRange(pos)) return null;
    const dep0 = entry.amount0 > 0n && entry.amount1 === 0n, dep1 = entry.amount1 > 0n && entry.amount0 === 0n;
    if (!dep0 && !dep1) return null;
    const sa = sqrtPriceAtTick(pos.tickLower), sb = sqrtPriceAtTick(pos.tickUpper);
    const [full0] = amountsForLiquidity(sa, sa, sb, pos.liquidity), [, full1] = amountsForLiquidity(sb, sa, sb, pos.liquidity);
    const bought = dep0 ? pos.key.currency1 : pos.key.currency0, got = dep0 ? pos.amount1 : pos.amount0, full = dep0 ? full1 : full0;
    const fill = full > 0n ? Math.min(1, Number(got * 10000n / full) / 10000) : 0;
    return { deposit: dep0 ? pos.key.currency0 : pos.key.currency1, bought, got, full, fill, fee: got * ORDER_FEE_BPS / 10000n };
  }
  // close an order: withdraw everything, 1% of what it bought goes to Elyora, the rest and all earned fees to the owner
  function buildCloseOrder(pos, owner, info, slipBps = 100) {
    return buildRemoveMany([pos], owner, 100, slipBps, info && info.fee > 0n ? { currency: info.bought, amount: info.fee, to: FEE_TO } : null);
  }
  const buildCollect = (pos, owner) => buildCollectMany([pos], owner);
  const buildRemove = (pos, owner, pct, slipBps = 100) => buildRemoveMany([pos], owner, pct, slipBps);

  // ---------------- Permit2 for the PositionManager ----------------
  const P2 = new ethers.Contract(ELYSIUM.PERMIT2, ['function allowance(address,address,address) view returns (uint160 amount,uint48 expiration,uint48 nonce)'], P);
  const ERC = ['function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)'];
  async function approvalsFor(owner, needs) { // needs: [{ token, amount }]
    const now = Math.floor(Date.now() / 1000), out = [];
    for (const n of needs) {
      if (isNative(n.token) || n.amount === 0n) continue;
      const [erc, p2] = await Promise.all([retry(() => new ethers.Contract(n.token, ERC, P).allowance(owner, ELYSIUM.PERMIT2)), retry(() => P2.allowance(owner, n.token, ELYSIUM.POSITION_MANAGER))]);
      out.push({ ...n, needsErc20: erc < n.amount, needsPermit: p2.amount < n.amount || Number(p2.expiration) < now + 60, nonce: Number(p2.nonce) });
    }
    return out;
  }
  const approveTx = (token, amount) => ({ to: token, data: new ethers.Interface(ERC).encodeFunctionData('approve', [ELYSIUM.PERMIT2, amount]), value: 0n });
  function permitData(items) { // items needing a Permit2 allowance for the PositionManager
    const now = Math.floor(Date.now() / 1000), exp = now + 30 * 60;
    const details = items.map(i => ({ token: i.token, amount: i.amount, expiration: exp, nonce: i.nonce }));
    const domain = { name: 'Permit2', chainId: ELYSIUM.chainId, verifyingContract: ELYSIUM.PERMIT2 };
    const PD = [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }];
    if (details.length === 1) return { batch: false, domain, types: { PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }], PermitDetails: PD }, data: { details: details[0], spender: ELYSIUM.POSITION_MANAGER, sigDeadline: BigInt(exp) } };
    return { batch: true, domain, types: { PermitBatch: [{ name: 'details', type: 'PermitDetails[]' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }], PermitDetails: PD }, data: { details, spender: ELYSIUM.POSITION_MANAGER, sigDeadline: BigInt(exp) } };
  }

  // ---------------- positions ----------------
  const TRANSFER = ethers.id('Transfer(address,address,uint256)');
  async function tokenIdsOf(owner) {
    const topic = ethers.zeroPadValue(owner, 32);
    const head = await retry(() => P.getBlockNumber());
    const ids = new Set();
    // the public RPC accepts wide ranges for an indexed filter; fall back to chunks if it refuses
    const ranges = [[ELYSIUM.POOL_MANAGER_BLOCK, head]]; let splits = 0;
    while (ranges.length) {
      const [a, b] = ranges.shift();
      try {
        const logs = await P.send('eth_getLogs', [{ address: ELYSIUM.POSITION_MANAGER, topics: [TRANSFER, null, topic], fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) }]);
        for (const l of logs) ids.add(BigInt(l.topics[3]));
      } catch (e) {
        // split only when the RPC says the block range is too wide; a rate limit just needs a retry, which the provider already did
        const msg = JSON.stringify(e.error || e.info || e.message || '');
        if (/rate limit/i.test(msg) || !/range|too (many|large)|block/i.test(msg) || b - a < 500000 || ++splits > 40) throw e;
        const m = Math.floor((a + b) / 2); ranges.push([a, m], [m + 1, b]);
      }
    }
    const owned = [];
    await Promise.all([...ids].map(async id => { const o = await retry(() => pm.ownerOf(id)).catch(() => null); if (o && lc(o) === lc(owner)) owned.push(id); }));
    return owned.sort((a, b) => (a > b ? -1 : 1));
  }
  async function position(tokenId) {
    const [{ poolKey, info }, liquidity] = await Promise.all([retry(() => pm.getPoolAndPositionInfo(tokenId)), retry(() => pm.getPositionLiquidity(tokenId))]);
    const key = { currency0: poolKey.currency0, currency1: poolKey.currency1, fee: Number(poolKey.fee), tickSpacing: Number(poolKey.tickSpacing), hooks: poolKey.hooks };
    const signed24 = v => (v >= 0x800000 ? v - 0x1000000 : v);
    const tickLower = signed24(Number((info >> 8n) & 0xffffffn)), tickUpper = signed24(Number((info >> 32n) & 0xffffffn));
    const id = chain.poolId(key);
    const live = await chain.v4Live(key).catch(() => null);
    const sqrtP = live ? live.sqrtPriceX96 : 0n;
    const [amount0, amount1] = sqrtP ? amountsForLiquidity(sqrtP, sqrtPriceAtTick(tickLower), sqrtPriceAtTick(tickUpper), liquidity) : [0n, 0n];
    let fees0 = 0n, fees1 = 0n;
    try {
      const salt = ethers.zeroPadValue(ethers.toBeHex(tokenId), 32);
      const [[g0, g1], last] = await Promise.all([retry(() => sv.getFeeGrowthInside(id, tickLower, tickUpper)), retry(() => sv.getPositionInfo(id, ELYSIUM.POSITION_MANAGER, tickLower, tickUpper, salt))]);
      const mod = 1n << 256n;
      fees0 = (last.liquidity * ((g0 - last.feeGrowthInside0LastX128 + mod) % mod)) / Q128;
      fees1 = (last.liquidity * ((g1 - last.feeGrowthInside1LastX128 + mod) % mod)) / Q128;
    } catch { /* fees unknown */ }
    const tick = live ? live.tick : null;
    return { tokenId, key, poolId: id, tickLower, tickUpper, liquidity, amount0, amount1, fees0, fees1, inRange: tick != null && tick >= tickLower && tick < tickUpper, tick };
  }

  return { keyFor, poolState, marketPrice, plan, orderPlan, entryOf, orderInfo, buildCloseOrder, buildMint, buildCollect, buildRemove, buildCollectMany, buildRemoveMany, approvalsFor, approveTx, permitData, tokenIdsOf, position, sqrtPriceAtTick, FEE_TIERS };
}

// sqrt price (Q96) from a raw price (amount1 per amount0)
export function sqrtPriceFromPrice(price) {
  const s = Math.sqrt(price);
  const exp = Math.floor(Math.log2(s));
  const mant = s / 2 ** exp;
  return (BigInt(Math.round(mant * 2 ** 52)) * (1n << 96n) * (exp >= 0 ? 1n << BigInt(exp) : 1n)) / (1n << 52n) / (exp < 0 ? 1n << BigInt(-exp) : 1n);
}
