// Run: npm run sim:stakes   (needs the Elysium RPC; one eth_simulateV1 run, nothing is sent)
// Elyora Stakes against the live Uniswap v4 PoolManager on Elysium. In the simulation: create a plain ELYORA / HYPE
// pool at the Montra price, deploy the vault, deposit three ways, trade through the pool with Uniswap's Universal
// Router to earn fees, add HYPE rewards, claim, withdraw, and check every rule that protects deposits.
import { createRequire } from 'module';
import fs from 'fs';
const { ethers } = createRequire(import.meta.url)('ethers');
const { createChain, ELYSIUM, NATIVE } = await import('./lib/chain.mjs');
const { sqrtPriceAtTick } = await import('./lib/lp.mjs');
const chain = createChain(ethers), P = chain.provider, enc = ethers.AbiCoder.defaultAbiCoder();
const A_ = JSON.parse(fs.readFileSync(new URL('../out/ElyoraStakes.json', import.meta.url), 'utf8'));
const V = new ethers.Interface(A_.abi);
const E = ethers.getAddress('0x335D0E915af9d11489b8502FE980aCd5660C7796'); // ELYORA
const FEE_TO = '0x710E3b690eBc703A166e4754783C49937F4F4121';
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log(c ? '  ✓' : '  ✗', m); };
const hex = v => '0x' + BigInt(v).toString(16), eth = ethers.parseEther, fmt = v => Number(ethers.formatEther(v)).toLocaleString('en-US', { maximumFractionDigits: 6 });

// price: the Montra ELYORA pool (HYPE is currency0 there too)
const sv = new ethers.Contract(ELYSIUM.STATE_VIEW, ['function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)'], P);
const [sqrtP] = await sv.getSlot0('0x34aee1e951e6e564009de56b2685507dff7de289edb3d39808aa37f7c3193874');
// a fresh 1% pool that does not exist on chain (the live vault's pool uses tick spacing 201), full range
const fee = 10000, ts = 199, tl = -887142, tu = 887142;
const keyT = [NATIVE, E, fee, ts, NATIVE];
const pm = new ethers.Interface(['function initialize((address,address,uint24,int24,address),uint160) returns (int24)']);
const live = await P.call({ to: ELYSIUM.STATE_VIEW, data: sv.interface.encodeFunctionData('getSlot0', [ethers.keccak256(enc.encode(['address', 'address', 'uint24', 'int24', 'address'], keyT))]) });
ok(BigInt(live.slice(0, 66)) === 0n, 'a fresh ELYORA / HYPE pool (1%, no hook) does not exist yet on chain (created in the simulation)');

const [D, A, B, C, S, X, F, D1, D2] = Array.from({ length: 9 }, () => ethers.Wallet.createRandom().address);
const vault = ethers.getCreateAddress({ from: D1, nonce: 0 }), vault2 = ethers.getCreateAddress({ from: D2, nonce: 0 }); // each deployer's first transaction
const MONTRA_ELYORA = '0x34aee1e951e6e564009de56b2685507dff7de289edb3d39808aa37f7c3193874';
const deploy = cap => A_.bytecode + enc.encode(['address', 'uint24', 'int24', 'int24', 'int24', 'uint160', 'uint160', 'uint256', 'bytes32'],
  [E, fee, ts, tl, tu, sqrtPriceAtTick(tl), sqrtPriceAtTick(tu), cap, MONTRA_ELYORA]).slice(2);

const NS = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n, w32 = v => ethers.toBeHex(v, 32);
const balS = a => ethers.keccak256(enc.encode(['address', 'uint256'], [a, NS]));
const allowS = (a, sp) => ethers.keccak256(enc.encode(['address', 'bytes32'], [sp, ethers.keccak256(enc.encode(['address', 'uint256'], [a, NS + 1n]))]));
const p2S = (a, spender) => ethers.keccak256(enc.encode(['address', 'bytes32'], [spender, ethers.keccak256(enc.encode(['address', 'bytes32'], [E, ethers.keccak256(enc.encode(['address', 'uint256'], [a, 1]))]))]));
const bigE = eth('500000000'), exp = BigInt(Math.floor(Date.now() / 1000) + 86400 * 30) << 160n;
const tokStart = eth('100000000');
const overrides = {
  [D]: { balance: hex(eth('10')) },  [D1]: { balance: hex(eth('10')) }, [D2]: { balance: hex(eth('10')) }, [A]: { balance: hex(eth('100')) }, [B]: { balance: hex(eth('100')) }, [C]: { balance: hex(eth('10')) },
  [S]: { balance: hex(eth('100')) }, [X]: { balance: hex(eth('10')) }, [F]: { balance: hex(eth('100')) }, [FEE_TO]: { balance: hex(eth('10')) },
  [E]: { stateDiff: {
    [balS(A)]: w32(tokStart), [balS(C)]: w32(tokStart), [balS(S)]: w32(bigE), [balS(B)]: w32(tokStart),
    [allowS(A, vault)]: w32(bigE), [allowS(C, vault)]: w32(bigE), [allowS(B, vault2)]: w32(bigE),
    [allowS(S, ELYSIUM.PERMIT2)]: w32(bigE) } },
  [ELYSIUM.PERMIT2]: { stateDiff: { [p2S(S, ELYSIUM.UNIVERSAL_ROUTER)]: w32(bigE | exp) } },
};

const erc = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
const call = (from, to, data, value = 0n) => ({ from, to, data, value: hex(value), gas: hex(8_000_000) });
const v = (fn, args = [], from, value = 0n, to = vault) => call(from, to, V.encodeFunctionData(fn, args), value);
const tokBal = a => call(D, E, erc.encodeFunctionData('balanceOf', [a]));
const route = (from, to) => ({ kind: 'v4', hops: [{ pool: { key: { currency0: NATIVE, currency1: E, fee, tickSpacing: ts, hooks: NATIVE } }, currencyIn: from, currencyOut: to, zeroForOne: from === NATIVE }] });
const buy = chain.buildSwap(route(NATIVE, E), eth('3'), 0n);
const sell = chain.buildSwap(route(E, NATIVE), eth('9000000'), 0n);

const latest = await P.getBlock('latest'), T = latest.timestamp + 12;
const named = [];
const N = (name, c) => { named.push(name); return c; };
const blocks = [
  { blockOverrides: { time: hex(T) }, stateOverrides: overrides, calls: [
    N('deploy', { from: D1, data: deploy(ethers.MaxUint256), gas: hex(15_000_000) }),
    N('hypeOnlyEmpty', v('depositHype', [0], B, eth('1'))),                 // pool has no liquidity yet: refused
    N('aBoth', v('depositBoth', [eth('50000000'), 0], A, eth('20'))),       // creates the pool at the Montra price, then deposits
    N('newPrice', call(D, ELYSIUM.STATE_VIEW, sv.interface.encodeFunctionData('getSlot0', [ethers.keccak256(enc.encode(['address', 'address', 'uint24', 'int24', 'address'], keyT))]))),
    N('aTok', tokBal(A)),
    N('acc0a', v('accFee0', [], D)), N('po0a', v('protocolOwed0', [], D)),
    N('bHype', v('depositHype', [0], B, eth('5'))),
    N('acc0b', v('accFee0', [], D)), N('po0b', v('protocolOwed0', [], D)), N('acc1a', v('accFee1', [], D)), N('po1a', v('protocolOwed1', [], D)),
    N('cTok', v('depositToken', [eth('10000000'), 0], C)),
    N('acc1b', v('accFee1', [], D)), N('po1b', v('protocolOwed1', [], D)),
    // GHSA-fc2r-w97m-7x24: an existing staker stakes again with one coin. Its existing liquidity must get its share
    // of the fee from that deposit's own swap, not lose it.
    N('aPend0', v('pending', [A], D)),
    N('aHype', v('depositHype', [0], A, eth('5'))),
    N('aPend1', v('pending', [A], D)),
    N('slip', v('depositHype', [ethers.MaxUint256 / 2n], B, eth('1'))),     // minimum not met: refused
    N('buy', call(S, buy.to, buy.data, buy.value)),
    N('sell', call(S, sell.to, sell.data, sell.value)),
    N('rewards', v('addRewards', [], F, eth('7'))),
    N('liqA', v('liquidityOf', [A], D)), N('liqB', v('liquidityOf', [B], D)), N('liqC', v('liquidityOf', [C], D)),
  ] },
  { blockOverrides: { time: hex(T + 7 * 86400 + 60) }, calls: [
    N('pendA', v('pending', [A], D)),
    N('xSteal', v('withdraw', [1, 0, 0, 0], X)),                             // X has nothing: refused
    N('xLower', v('lowerFee', [0], X)), N('xCap', v('raiseCap', [1], X)),    // only FEE_TO
    N('aClaim', v('claim', [], A)),
    N('aTok2', tokBal(A)),
    N('bOut', v('withdraw', [0n, 1, 0, 0], B)),                              // placeholder, filled below
    N('cOut', v('withdraw', [0n, 0, 0, 0], C)),
    N('upFee', v('lowerFee', [500], FEE_TO)),                                // raising: refused
    N('downFee', v('lowerFee', [300], FEE_TO)),
    N('feeNow', v('feeBps', [], D)),
    N('feeToTok0', tokBal(FEE_TO)),
    N('protocol', v('claimProtocolFees', [], X)),                            // anyone can trigger, money goes to FEE_TO
    N('feeToTok1', tokBal(FEE_TO)),
    N('aOut', v('withdraw', [0n, 2, 0, 0], A)),
    N('total', v('totalLiquidity', [], D)),
    N('vaultTok', tokBal(vault)),
    N('owedP', v('protocolOwed1', [], D)),
    // beta cap: a second vault with a small cap
    N('reseed', v('depositBoth', [eth('50000000'), 0], C, eth('2'))),  // C puts liquidity back so the pool has a fair price
    N('deploy2', { from: D2, data: deploy(1000n), gas: hex(15_000_000) }),
    N('capHit', v('depositBoth', [eth('1000000'), 0], B, eth('1'), vault2)),
    N('capUp', v('raiseCap', [ethers.MaxUint256], FEE_TO, 0n, vault2)),
    N('capOk', v('depositBoth', [eth('1000000'), 0], B, eth('1'), vault2)),
  ] },
];
// withdraw amounts need each user's liquidity: run once to read them, then again with the real numbers
async function run() { return P.send('eth_simulateV1', [{ blockStateCalls: blocks, validation: false, traceTransfers: true }, 'latest']); }
const idx = n => named.indexOf(n), flat = r => r.flatMap(b => b.calls);
let res = flat(await run());
if (process.env.DEBUG) named.forEach((n, i) => console.log(n, res[i].status, JSON.stringify(res[i].error || '').slice(0, 200), res[i].returnData.slice(0, 66)));
const liq = n => BigInt(res[idx(n)].returnData);
const setW = (name, l, mode) => { const i = named.indexOf(name), b = i < blocks[0].calls.length ? 0 : 1, j = b ? i - blocks[0].calls.length : i;
  const who = blocks[b].calls[j].from; blocks[b].calls[j] = v('withdraw', [l, mode, 0, 0], who); };
setW('bOut', liq('liqB'), 1); setW('cOut', liq('liqC'), 0); setW('aOut', liq('liqA'), 2);
res = flat(await run());
const R = n => res[idx(n)], st = n => R(n).status === '0x1', err = n => (st(n) ? '' : ' :: ' + JSON.stringify(R(n).error).slice(0, 160));
const dec = (fn, n) => V.decodeFunctionResult(fn, R(n).returnData);
// native HYPE moved to an address inside a call (from the simulator's transfer logs)
const hypeTo = (n, who) => (R(n).logs || []).filter(l => l.address.toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' && ('0x' + l.topics[2].slice(26)).toLowerCase() === who.toLowerCase()).reduce((s, l) => s + BigInt(l.data), 0n);

ok(st('deploy') && R('deploy').returnData.length > 1000, 'vault deployed' + err('deploy'));
ok(!st('hypeOnlyEmpty'), 'one-coin deposit is refused while the pool has no liquidity');
ok(st('aBoth'), `first deposit (both coins) went through` + err('aBoth'));
ok(BigInt(R('newPrice').returnData.slice(0, 66)) === sqrtP, 'the vault created the pool in the same transaction, at exactly the Montra pool\'s live price');
ok(BigInt(R('aTok').returnData) > tokStart - eth('50000000'), `A got unused ELYORA back (holds ${fmt(BigInt(R('aTok').returnData))})`);
ok(st('bHype'), 'B deposited HYPE only' + err('bHype'));
ok(st('cTok'), 'C deposited ELYORA only' + err('cTok'));
// GHSA-h542-v2v4-r3fj (HEY Research Lab): the swap inside a one-coin deposit pays the pool fee to the vault's position.
// That fee must be booked for the stakers and FEE_TO, not refunded to the depositor.
const U = n => BigInt(R(n).returnData);
ok(U('acc0b') > U('acc0a') && U('po0b') > U('po0a'), `HYPE-only deposit: its swap fee is booked for stakers and FEE_TO (protocol +${fmt(U('po0b') - U('po0a'))} HYPE)`);
const [ap0] = dec('pending', 'aPend0'), [ap1] = dec('pending', 'aPend1');
ok(st('aHype') && ap1 > ap0, `an existing staker who stakes again with one coin keeps its share of that swap's fee (+${fmt(ap1 - ap0)} HYPE)` + err('aHype'));
ok(U('acc1b') > U('acc1a') && U('po1b') > U('po1a'), `ELYORA-only deposit: its swap fee is booked for stakers and FEE_TO (protocol +${fmt(U('po1b') - U('po1a'))} ELYORA)`);
ok(!st('slip'), 'a deposit below the caller\'s minimum is refused');
ok(st('buy') && st('sell'), 'swaps through the pool with Uniswap\'s Universal Router' + err('buy') + err('sell'));
ok(st('rewards'), '7 HYPE rewards added');
const [pH, pT] = dec('pending', 'pendA');
ok(pH > 0n, `A's booked earnings before claiming: ${fmt(pH)} HYPE (rewards + fees collected so far; pool fees not yet collected are added at the next action)`);
ok(!st('xSteal'), 'someone without a position cannot withdraw');
ok(!st('xLower') && !st('xCap'), 'only FEE_TO can lower the fee or raise the cap');
ok(st('aClaim'), 'A claimed' + err('aClaim'));
const aGotHype = hypeTo('aClaim', A), aGotTok = BigInt(R('aTok2').returnData) - BigInt(R('aTok').returnData);
ok(aGotHype > 0n && aGotTok > 0n, `claim paid A ${fmt(aGotHype)} HYPE and ${fmt(aGotTok)} ELYORA`);
// the test's own trades sell about 7.6 HYPE worth of ELYORA into the pool, so B's position lost value to the price move (impermanent loss)
ok(st('bOut') && hypeTo('bOut', B) > eth('3.5'), `B withdrew everything as HYPE: ${fmt(hypeTo('bOut', B))} HYPE for 5 deposited, after the test's net sell moved the price` + err('bOut'));
ok(st('cOut'), 'C withdrew both coins' + err('cOut'));
ok(!st('upFee'), 'the fee cannot be raised');
ok(st('downFee') && dec('feeBps', 'feeNow')[0] === 300n, 'FEE_TO lowered the fee to 3%');
const protoTok = BigInt(R('feeToTok1').returnData) - BigInt(R('feeToTok0').returnData);
ok(st('protocol') && protoTok > 0n && hypeTo('protocol', FEE_TO) > 0n, `protocol fees went to FEE_TO: ${fmt(hypeTo('protocol', FEE_TO))} HYPE, ${fmt(protoTok)} ELYORA`);
ok(hypeTo('protocol', X) === 0n, 'the caller of claimProtocolFees got nothing');
ok(st('aOut'), 'A, the last one out, withdrew "all as ELYORA"' + err('aOut'));
ok(hypeTo('aOut', A) > eth('1'), `with no other liquidity left, no swap is made and A gets the HYPE back as it is: ${fmt(hypeTo("aOut", A))} HYPE`);
ok(dec('totalLiquidity', 'total')[0] === 0n, 'everyone is out: no liquidity left in the vault');
console.log(`    ELYORA left in the vault after everyone left: ${fmt(BigInt(R('vaultTok').returnData))} (rounding dust)`);
ok(BigInt(R('vaultTok').returnData) < eth('1'), 'no meaningful ELYORA stuck in the vault');
ok(st('deploy2') && !st('capHit'), 'beta cap: a deposit over the cap is refused');
ok(st('capUp') && st('capOk'), 'FEE_TO raised the cap and the deposit went through' + err('capOk'));
console.log(`    gas: deposit both ${Number(R('aBoth').gasUsed).toLocaleString()}, HYPE only ${Number(R('bHype').gasUsed).toLocaleString()}, claim ${Number(R('aClaim').gasUsed).toLocaleString()}, withdraw to HYPE ${Number(R('bOut').gasUsed).toLocaleString()}`);
process.exit(fails ? 1 : 0);
