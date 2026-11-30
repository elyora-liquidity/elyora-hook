// Run: node scripts/compile.js && node test/hookfees.sim.mjs   (needs the Elysium RPC; eth_simulateV1, nothing is sent)
// ElyoraHook regression tests for the findings in GHSA-h542-v2v4-r3fj (HEY Research Lab) and the afterSwap loop:
//  1. A second order in a range that already earned trading fees can be placed, does not take those fees, and the
//     first order keeps them.
//  2. afterSwap only visits ranges that hold orders: a swap across thousands of empty ranges stays cheap.
//  3. Pools on the hook need a tick spacing of at least 10.
// The hook runs at an address ending in the 0x20C0 permission bits, against the live Uniswap v4 PoolManager on Elysium.
import { createRequire } from 'module';
import fs from 'fs';
const { ethers } = createRequire(import.meta.url)('ethers');
const { createChain, NATIVE } = await import('./lib/chain.mjs');
const { sqrtPriceAtTick } = await import('./lib/lp.mjs');
const chain = createChain(ethers), P = chain.provider;
const J = n => JSON.parse(fs.readFileSync(new URL(`../out/${n}.json`, import.meta.url), 'utf8'));
const H = { ...J('ElyoraHook'), ...(process.env.HOOK_CODE ? { deployedBytecode: JSON.parse(fs.readFileSync(process.env.HOOK_CODE, 'utf8')).deployedBytecode } : {}) }, R = J('TestRouter'), T = J('TestToken');
const HI = new ethers.Interface(H.abi), RI = new ethers.Interface(R.abi), TI = new ethers.Interface(T.abi);
const HOOK = ethers.getAddress('0xe1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e120c0');
const ROUTER = ethers.getAddress('0x7e57000000000000000000000000000000000001');
const TOK = ethers.getAddress('0x7e57000000000000000000000000000000000002'); // currency1 (HYPE is currency0)
const FEE_TO = '0x710E3b690eBc703A166e4754783C49937F4F4121';
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log(c ? '  ✓' : '  ✗', m); };
const hex = v => '0x' + BigInt(v).toString(16), eth = ethers.parseEther;
const [ALICE, BOB, X] = [0, 1, 2].map(() => ethers.Wallet.createRandom().address);

const key = [NATIVE, TOK, 0x800000, 60, HOOK];
const key10 = [NATIVE, TOK, 0x800000, 10, HOOK];
const key5 = [NATIVE, TOK, 0x800000, 5, HOOK];
const call = (from, to, data, value = 0n) => ({ from, to, data, value: hex(value), gas: hex(25_000_000) });
const h = (fn, args, from = X, value = 0n) => call(from, HOOK, HI.encodeFunctionData(fn, args), value);
const r = (fn, args) => call(X, ROUTER, RI.encodeFunctionData(fn, args));
const balOf = a => call(X, TOK, TI.encodeFunctionData('balanceOf', [a]));
const named = []; const N = (n, c) => { named.push(n); return c; };

const latest = await P.getBlock('latest'), T0 = latest.timestamp + 12;
const blocks = [
  { blockOverrides: { time: hex(T0) },
    stateOverrides: { [HOOK]: { code: H.deployedBytecode }, [ROUTER]: { code: R.deployedBytecode, balance: hex(eth('100000')) },
      [TOK]: { code: T.deployedBytecode }, [ALICE]: { balance: hex(eth('100')) }, [BOB]: { balance: hex(eth('100')) }, [X]: { balance: hex(eth('10')) } },
    calls: [
      N('mint', call(X, TOK, TI.encodeFunctionData('mint', [ROUTER, eth('100000000')]))),
      N('create', h('createPool', [key, sqrtPriceAtTick(0), 3000])),
      N('create10', h('createPool', [key10, sqrtPriceAtTick(0), 3000])),
      N('create5', h('createPool', [key5, sqrtPriceAtTick(0), 3000])),           // tick spacing below 10: refused
      N('lp', r('addLiquidity', [key, -6000, 6000, eth('1000')])),
      N('lp10', r('addLiquidity', [key10, -600, 600, eth('1000')])),
    ] },
  // after the launch window
  { blockOverrides: { time: hex(T0 + 3600) }, calls: [
      N('alice', h('place', [key, 600, true, eth('1')], ALICE, eth('10'))),      // sell HYPE in [600, 660], above the price
      N('up', r('swapTo', [key, false, sqrtPriceAtTick(630)])),                  // into the range, not through it
    ] },
  { blockOverrides: { time: hex(T0 + 3600 + 61) }, calls: [
      N('down', r('swapTo', [key, true, sqrtPriceAtTick(300)])),                 // and back out below it
      N('info1', h('epochInfo', [1])),
      N('bob', h('place', [key, 600, true, eth('1')], BOB, eth('10'))),          // reverted before the fix
      N('feesA', h('feesOf', [1, ALICE])), N('feesB', h('feesOf', [1, BOB])),
      N('through', r('swapTo', [key, false, sqrtPriceAtTick(900)])),             // through the range: the epoch fills
      N('info2', h('epochInfo', [1])),
      N('feesA2', h('feesOf', [1, ALICE])), N('feesB2', h('feesOf', [1, BOB])),
      N('aBal0', balOf(ALICE)), N('aClaim', h('claim', [1], ALICE)), N('aBal1', balOf(ALICE)),
      N('bBal0', balOf(BOB)), N('bClaim', h('claim', [1], BOB)), N('bBal1', balOf(BOB)),
      N('hookTok', balOf(HOOK)),
      // the loop: one order far above the price on the tick-spacing-10 pool, then one swap across ~5,000 empty ranges
      N('far', h('place', [key10, 50000, true, eth('1')], ALICE, eth('10'))),
      N('big', r('swapTo', [key10, false, sqrtPriceAtTick(51000)])),
      N('farInfo', h('epochInfo', [2])),
    ] },
];
const res = (await P.send('eth_simulateV1', [{ blockStateCalls: blocks, validation: false, traceTransfers: true }, 'latest'])).flatMap(b => b.calls);
const C = n => res[named.indexOf(n)], st = n => C(n).status === '0x1', err = n => (st(n) ? '' : ' :: ' + JSON.stringify(C(n).error || '').slice(0, 200));
const dec = (fn, n) => HI.decodeFunctionResult(fn, C(n).returnData), U = n => BigInt(C(n).returnData), f = v => ethers.formatEther(v);
if (process.env.DEBUG) named.forEach((n, i) => console.log(n, res[i].status, err(n), Number(res[i].gasUsed)));

ok(st('mint') && st('create') && st('create10') && st('lp') && st('lp10'), 'pools created on the hook with liquidity' + err('create') + err('lp'));
ok(!st('create5'), 'a pool with tick spacing below 10 is refused');
ok(st('alice'), 'Alice placed an order (sell HYPE in [600, 660])' + err('alice'));
ok(st('up') && st('down'), 'the price traded into the range and back out' + err('up') + err('down'));
ok(dec('epochInfo', 'info1')[0] === false, 'the epoch is still open (not filled)');
ok(st('bob'), 'Bob joined the same range after it earned fees (this reverted with CurrencyNotSettled before the fix)' + err('bob'));
const [a0, a1] = dec('feesOf', 'feesA'), [b0, b1] = dec('feesOf', 'feesB');
ok(a0 + a1 > 0n, `the fees the range earned before Bob joined are Alice's: ${f(a0)} HYPE, ${f(a1)} token`);
ok(b0 === 0n && b1 === 0n, 'Bob starts with no fees: he did not take any of them');
ok(st('through') && dec('epochInfo', 'info2')[0] === true, 'a swap through the range filled the epoch' + err('through'));
const [a20, a21] = dec('feesOf', 'feesA2'), [b20, b21] = dec('feesOf', 'feesB2');
ok(a21 > b21 && a20 >= b20, `after the fill Alice has more fees than Bob (${f(a21)} vs ${f(b21)} token): she was in the range longer`);
ok(st('aClaim') && st('bClaim'), 'both claimed' + err('aClaim') + err('bClaim'));
const aGot = U('aBal1') - U('aBal0'), bGot = U('bBal1') - U('bBal0');
ok(aGot > bGot, `same liquidity, Alice got more for her earlier fees: ${f(aGot)} vs ${f(bGot)} token`);
ok(U('hookTok') < 10n, `nothing left in the hook after both claims (${U('hookTok')} wei of rounding)`);
ok(st('far') && st('big'), 'an order far above the price, and one swap across thousands of empty ranges' + err('far') + err('big'));
ok(dec('epochInfo', 'farInfo')[0] === true, 'the far order filled inside that swap');
const gas = Number(C('big').gasUsed);
ok(gas < 3_000_000, `the swap visited only ranges that hold orders: ${gas.toLocaleString()} gas for ~5,000 ranges crossed`);
process.exit(fails ? 1 : 0);
