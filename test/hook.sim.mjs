// Run: npm run sim   (needs network access to the Elysium RPC; uses eth_simulateV1, nothing is sent)
// Elyora hook against the real Uniswap v4 PoolManager on Elysium, in one eth_simulateV1 run. Nothing is sent.
// The hook's code is placed at an address ending in the 0x20C0 permission bits by state override.
// Block 1: create a MONTRA/HYPE pool on the hook (0.3% base fee) and add liquidity through Uniswap's PositionManager.
// Block 2 (after the launch window): place a limit order, push the price through it with a swap through the
// Universal Router, check it filled inside the swap, claim it (1% to Elyora), place and cancel a second order.
import { createRequire } from 'module';
import fs from 'fs';
const { ethers } = createRequire(import.meta.url)('ethers');
const { createChain, ELYSIUM, NATIVE } = await import('./lib/chain.mjs');
const { createLP, sqrtPriceAtTick, liquidityForAmounts } = await import('./lib/lp.mjs');
const chain = createChain(ethers), lp = createLP(ethers, chain), P = chain.provider, enc = ethers.AbiCoder.defaultAbiCoder();
const H = JSON.parse(fs.readFileSync(new URL('../out/ElyoraHook.json', import.meta.url), 'utf8'));
const hookI = new ethers.Interface(H.abi);
const M = ethers.getAddress('0x063f7cc5339f92a5fd7baf3d22233044fda1f327');
const HOOK = ethers.getAddress('0xe1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e120c0');
const FEE_TO = '0x710E3b690eBc703A166e4754783C49937F4F4121';
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log(c ? '  ✓' : '  ✗', m); };
const hex = v => '0x' + BigInt(v).toString(16);

// price from the live MONTRA/HYPE 1% pool
const live = await lp.poolState({ currency0: NATIVE, currency1: M, fee: 10000, tickSpacing: 200, hooks: NATIVE });
const key = { currency0: NATIVE, currency1: M, fee: 0x800000, tickSpacing: 60, hooks: HOOK };
const keyT = [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks];
const sqrtP = live.sqrtPriceX96, tick0 = Math.floor(Math.log((Number(sqrtP) / 2 ** 96) ** 2) / Math.log(1.0001));
const poolId = ethers.keccak256(enc.encode(['address', 'address', 'uint24', 'int24', 'address'], keyT));

const [U, S, O, O2] = [0, 1, 2, 3].map(() => ethers.Wallet.createRandom().address);
const NS = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
const balS = a => ethers.keccak256(enc.encode(['address', 'uint256'], [a, NS]));
const allowS = (a, sp) => ethers.keccak256(enc.encode(['address', 'bytes32'], [sp, ethers.keccak256(enc.encode(['address', 'uint256'], [a, NS + 1n]))]));
const p2S = (a, spender) => ethers.keccak256(enc.encode(['address', 'bytes32'], [spender, ethers.keccak256(enc.encode(['address', 'bytes32'], [M, ethers.keccak256(enc.encode(['address', 'uint256'], [a, 1]))]))]));
const big = ethers.parseEther('500000000'), exp = BigInt(Math.floor(Date.now() / 1000) + 86400) << 160n, w32 = v => ethers.toBeHex(v, 32);
const overrides = {
  [HOOK]: { code: H.deployedBytecode },
  [U]: { balance: hex(ethers.parseEther('1000')) }, [S]: { balance: hex(ethers.parseEther('10')) },
  [O]: { balance: hex(ethers.parseEther('100')) }, [O2]: { balance: hex(ethers.parseEther('10')) },
  [M]: { stateDiff: { [balS(U)]: w32(big), [balS(S)]: w32(big), [balS(O2)]: w32(big),
    [allowS(U, ELYSIUM.PERMIT2)]: w32(big), [allowS(S, ELYSIUM.PERMIT2)]: w32(big), [allowS(O2, HOOK)]: w32(big) } },
  [ELYSIUM.PERMIT2]: { stateDiff: { [p2S(U, ELYSIUM.POSITION_MANAGER)]: w32(big | exp), [p2S(S, ELYSIUM.UNIVERSAL_ROUTER)]: w32(big | exp) } },
};

// liquidity: 20 HYPE worth, spot shape from -50% to +100% around the price
const plan = lp.plan({ key, token: M, sqrtP, range: [0.5, 2], shape: 'spot', amount: { side: 'quote', value: ethers.parseEther('20') } });
const mint = lp.buildMint({ key, plan, owner: U, slipBps: 300 });
// limit order: sell 1 HYPE (currency0) in the range just above the price, i.e. buy MONTRA when it gets cheaper
const tl = (Math.floor(tick0 / 60) + 2) * 60, sa = sqrtPriceAtTick(tl), sb = sqrtPriceAtTick(tl + 60);
const L1 = liquidityForAmounts(sa, sa, sb, ethers.parseEther('1'), 0n);
// second order: sell MONTRA (currency1) below the price, then cancel it before anything fills
const tl2 = (Math.floor(tick0 / 60) - 3) * 60, sa2 = sqrtPriceAtTick(tl2), sb2 = sqrtPriceAtTick(tl2 + 60);
const L2 = liquidityForAmounts(sb2, sa2, sb2, 0n, ethers.parseEther('1000'));
// a MONTRA sell big enough to push the price through the first order
const swapAmt = plan.total1 / 4n;
const swap = chain.buildSwap({ kind: 'v4', hops: [{ pool: { key }, currencyIn: M, currencyOut: NATIVE, zeroForOne: false }] }, swapAmt, 0n);
const erc = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
const call = (from, to, data, value = 0n) => ({ from, to, data, value: hex(value), gas: hex(8_000_000) });
const H_ = (fn, args) => hookI.encodeFunctionData(fn, args);

const latest = await P.getBlock('latest'), T = latest.timestamp + 12;
const blocks = [
  { blockOverrides: { time: hex(T) }, stateOverrides: overrides, calls: [
    call(U, HOOK, H_('createPool', [keyT, sqrtP, 3000])),
    call(U, ELYSIUM.POOL_MANAGER, new ethers.Interface(['function initialize((address,address,uint24,int24,address),uint160)']).encodeFunctionData('initialize', [[NATIVE, M, 0x800000, 200, HOOK], sqrtP])), // a new pool, not through createPool
    call(U, HOOK, H_('currentFee', [poolId])),
    call(U, mint.to, mint.data, mint.value),
  ] },
  { blockOverrides: { time: hex(T + 30) }, calls: [call(U, HOOK, H_('currentFee', [poolId]))] },
  { blockOverrides: { time: hex(T + 300) }, calls: [
    call(U, HOOK, H_('currentFee', [poolId])),
    call(O, HOOK, H_('place', [keyT, tl - 120, true, L1]), ethers.parseEther('2')), // wrong side: at or below the price
    call(O, HOOK, H_('place', [keyT, tl, true, L1]), ethers.parseEther('2')),     // 2 HYPE sent, ~1 needed: rest refunded
    call(O2, HOOK, H_('place', [keyT, tl2, false, L2])),
    call(S, swap.to, swap.data, swap.value),
    call(U, HOOK, H_('epochInfo', [1])),
    call(U, HOOK, H_('currentFee', [poolId])),
    call(U, M, erc.encodeFunctionData('balanceOf', [FEE_TO])),
    call(O, HOOK, H_('claim', [1])),
    call(U, M, erc.encodeFunctionData('balanceOf', [O])),
    call(U, M, erc.encodeFunctionData('balanceOf', [FEE_TO])),
    call(O, HOOK, H_('claim', [1])), // twice: nothing left
    call(O2, HOOK, H_('cancel', [2])),
    call(U, M, erc.encodeFunctionData('balanceOf', [O2])),
  ] },
];
const r = await P.send('eth_simulateV1', [{ blockStateCalls: blocks, validation: false, traceTransfers: true }, 'latest']);
const [b1, b2, b3] = r.map(b => b.calls);
const err = c => (c.status === '0x1' ? '' : ' :: ' + JSON.stringify(c.error || c.returnData).slice(0, 220));
const u = d => BigInt(d), fee = c => Number(hookI.decodeFunctionResult('currentFee', c.returnData)[0]);

ok(b1[0].status === '0x1', 'pool created through the hook' + err(b1[0]));
ok(b1[1].status !== '0x1', 'creating a pool on the hook directly at the PoolManager is refused');
ok(fee(b1[2]) === 250000, `launch fee at the first block: ${fee(b1[2]) / 10000}%`);
ok(b1[3].status === '0x1', 'liquidity added through Uniswap PositionManager' + err(b1[3]));
const f30 = fee(b2[0]);
ok(f30 < 250000 && f30 > 3000, `30 s later the launch fee is falling: ${f30 / 10000}%`);
ok(fee(b3[0]) === 3000, `after the launch window: base fee ${fee(b3[0]) / 10000}%`);
ok(b3[1].status !== '0x1', 'an order on the wrong side of the price is refused');
ok(b3[2].status === '0x1', 'limit order placed (sell HYPE above the price)' + err(b3[2]));
const refund = (b3[2].logs || []).length >= 0; // native refund checked through transfers below
ok(b3[3].status === '0x1', 'second order placed with MONTRA' + err(b3[3]));
ok(b3[4].status === '0x1', 'swap through the Universal Router' + err(b3[4]));
const info = hookI.decodeFunctionResult('epochInfo', b3[5].returnData);
ok(info[0] === true, `the order filled inside the swap (holds ${ethers.formatEther(info[6])} MONTRA, ${ethers.formatEther(info[5])} HYPE)`);
const fAfter = fee(b3[6]);
ok(fAfter > 3000 && fAfter <= 23000, `fast move raises the fee: ${fAfter / 10000}%`);
ok(b3[8].status === '0x1', 'order claimed' + err(b3[8]));
const got = u(b3[9].returnData), feeGot = u(b3[10].returnData) - u(b3[7].returnData);
ok(got > 0n && feeGot === (got + feeGot) * 100n / 10000n, `owner got ${ethers.formatEther(got)} MONTRA, Elyora got exactly 1%: ${ethers.formatEther(feeGot)}`);
ok(b3[11].status !== '0x1', 'claiming twice is refused');
ok(b3[12].status === '0x1', 'unfilled order cancelled' + err(b3[12]));
const back = u(b3[13].returnData);
ok(back >= big - 2n && back <= big, `cancelled order returned the MONTRA (${ethers.formatEther(big - back)} short)`);
// native refund on place: O sent 2 HYPE, the range took about 1
const tr = (b3[2].logs || []).filter(l => l.address.toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
const backToO = tr.filter(l => ('0x' + l.topics[2].slice(26)).toLowerCase() === O.toLowerCase()).reduce((s, l) => s + u(l.data), 0n);
ok(backToO > ethers.parseEther('0.9') && backToO < ethers.parseEther('1.1'), `unused HYPE refunded on place: ${ethers.formatEther(backToO)}`);
const gas = Number(b3[4].gasUsed);
console.log(`    swap gas with one fill: ${gas.toLocaleString()}`);
process.exit(fails ? 1 : 0);
