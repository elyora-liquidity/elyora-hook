// Run: npm run sim:orders   (needs the Elysium RPC; one eth_simulateV1 run, nothing is sent)
// ElyoraOrders against the live Uniswap v4 PoolManager on Elysium:
//  - MONTRA / HYPE 1% pool (no hook): place a buy order, push the price through it with Uniswap's Universal Router,
//    settle it from a third wallet (the bot), claim it (1% to Elyora), place and cancel a second order
//  - the Montra ELYORA pool (Montra's own hook): place and cancel an order, to show Montra pools work
import { createRequire } from 'module';
import fs from 'fs';
const { ethers } = createRequire(import.meta.url)('ethers');
const { createChain, ELYSIUM, NATIVE } = await import('./lib/chain.mjs');
const { createLP, sqrtPriceAtTick, liquidityForAmounts } = await import('./lib/lp.mjs');
const chain = createChain(ethers), lp = createLP(ethers, chain), P = chain.provider, enc = ethers.AbiCoder.defaultAbiCoder();
const ART = JSON.parse(fs.readFileSync(new URL('../out/ElyoraOrders.json', import.meta.url), 'utf8'));
const I = new ethers.Interface(ART.abi);
const M = ethers.getAddress('0x063f7cc5339f92a5fd7baf3d22233044fda1f327'), E = ethers.getAddress('0x335D0E915af9d11489b8502FE980aCd5660C7796');
const FEE_TO = '0x710E3b690eBc703A166e4754783C49937F4F4121';
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log(c ? '  ✓' : '  ✗', m); };
const hex = v => '0x' + BigInt(v).toString(16), eth = ethers.parseEther, fmt = v => Number(ethers.formatEther(v)).toLocaleString('en-US', { maximumFractionDigits: 6 });

const keyM = [NATIVE, M, 10000, 200, NATIVE];                                         // MONTRA / HYPE 1%, no hook
const keyE = [NATIVE, E, 0x800000, 200, '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC'];  // Montra ELYORA pool
const st = await lp.poolState({ currency0: NATIVE, currency1: M, fee: 10000, tickSpacing: 200, hooks: NATIVE });
const tickM = Math.floor(Math.log((Number(st.sqrtPriceX96) / 2 ** 96) ** 2) / Math.log(1.0001));
const sv = new ethers.Contract(ELYSIUM.STATE_VIEW, ['function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)'], P);
const [, tickE] = await sv.getSlot0('0x34aee1e951e6e564009de56b2685507dff7de289edb3d39808aa37f7c3193874');

// order 1: sell 1 HYPE in the range just above the price (buys MONTRA when it gets cheaper)
const tl1 = (Math.floor(tickM / 200) + 1) * 200, L1 = liquidityForAmounts(sqrtPriceAtTick(tl1), sqrtPriceAtTick(tl1), sqrtPriceAtTick(tl1 + 200), eth('1'), 0n);
// order 2: sell 1000 MONTRA below the price, cancelled before it fills
const tl2 = (Math.floor(tickM / 200) - 3) * 200, L2 = liquidityForAmounts(sqrtPriceAtTick(tl2 + 200), sqrtPriceAtTick(tl2), sqrtPriceAtTick(tl2 + 200), 0n, eth('1000'));
// order 3, Montra ELYORA pool: sell 1,000,000 ELYORA below the price
const tE = Number(tickE), tl3 = (Math.floor(tE / 200) - 3) * 200, L3 = liquidityForAmounts(sqrtPriceAtTick(tl3 + 200), sqrtPriceAtTick(tl3), sqrtPriceAtTick(tl3 + 200), 0n, eth('1000000'));

const [D1, O, O2, K, S, X] = Array.from({ length: 6 }, () => ethers.Wallet.createRandom().address);
const C = ethers.getCreateAddress({ from: D1, nonce: 0 });
const NS = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n, w32 = v => ethers.toBeHex(v, 32);
const balS = a => ethers.keccak256(enc.encode(['address', 'uint256'], [a, NS]));
const allowS = (a, sp) => ethers.keccak256(enc.encode(['address', 'bytes32'], [sp, ethers.keccak256(enc.encode(['address', 'uint256'], [a, NS + 1n]))]));
const p2S = (a, spender) => ethers.keccak256(enc.encode(['address', 'bytes32'], [spender, ethers.keccak256(enc.encode(['address', 'bytes32'], [M, ethers.keccak256(enc.encode(['address', 'uint256'], [a, 1]))]))]));
const big = eth('500000000'), exp = BigInt(Math.floor(Date.now() / 1000) + 86400) << 160n;
const overrides = {
  [D1]: { balance: hex(eth('10')) }, [O]: { balance: hex(eth('10')) }, [O2]: { balance: hex(eth('10')) }, [K]: { balance: hex(eth('10')) },
  [S]: { balance: hex(eth('10')) }, [X]: { balance: hex(eth('10')) },
  [M]: { stateDiff: { [balS(O2)]: w32(big), [balS(S)]: w32(big), [allowS(O2, C)]: w32(big), [allowS(S, ELYSIUM.PERMIT2)]: w32(big) } },
  [E]: { stateDiff: { [balS(O2)]: w32(big), [allowS(O2, C)]: w32(big) } },
  [ELYSIUM.PERMIT2]: { stateDiff: { [p2S(S, ELYSIUM.UNIVERSAL_ROUTER)]: w32(big | exp) } },
};
const swap = chain.buildSwap({ kind: 'v4', hops: [{ pool: { key: { currency0: NATIVE, currency1: M, fee: 10000, tickSpacing: 200, hooks: NATIVE } }, currencyIn: M, currencyOut: NATIVE, zeroForOne: false }] }, eth('3000000'), 0n);
const erc = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
const call = (from, to, data, value = 0n) => ({ from, to, data, value: hex(value), gas: hex(8_000_000) });
const o = (fn, args, from, value = 0n) => call(from, C, I.encodeFunctionData(fn, args), value);
const bal = (tok, a) => call(K, tok, erc.encodeFunctionData('balanceOf', [a]));
const named = [], N = (n, c) => { named.push(n); return c; };
const calls = [
  N('deploy', { from: D1, data: ART.bytecode, gas: hex(15_000_000) }),
  N('wrong', o('place', [keyM, tl1 - 400, true, L1], O, eth('2'))),        // sell HYPE below the price: refused
  N('place1', o('place', [keyM, tl1, true, L1], O, eth('2'))),             // 2 HYPE sent, ~1 needed
  N('place2', o('place', [keyM, tl2, false, L2], O2)),
  N('place3', o('place', [keyE, tl3, false, L3], O2)),                     // Montra pool, Montra's hook
  N('early', o('settle', [1], K)),                                         // not crossed yet: refused
  N('swap', call(S, swap.to, swap.data, swap.value)),
  N('crossed', o('crossed', [1], K)),
  N('settle', o('settleMany', [[1, 2, 3]], K)),                            // the bot settles what is ready
  N('get1', o('getOrder', [1], K)),
  N('xClaim', o('claim', [1], X)),                                         // not the owner: refused
  N('xCancel', o('cancel', [2], X)),
  N('mBefore', bal(M, O)),
  N('claim', o('claim', [1], O)),
  N('mAfter', bal(M, O)),
  N('again', o('claim', [1], O)),                                          // twice: refused
  N('owed', o('protocolOwed', [M], K)),
  N('feeBefore', bal(M, FEE_TO)),
  N('proto', o('claimProtocolFees', [M], X)),                              // anyone triggers, FEE_TO receives
  N('feeAfter', bal(M, FEE_TO)),
  N('m2Before', bal(M, O2)),
  N('cancel2', o('cancel', [2], O2)),
  N('m2After', bal(M, O2)),
  N('e2Before', bal(E, O2)),
  N('cancel3', o('cancel', [3], O2)),
  N('e2After', bal(E, O2)),
];
const r = await P.send('eth_simulateV1', [{ blockStateCalls: [{ stateOverrides: overrides, calls }], validation: false, traceTransfers: true }, 'latest']);
const res = r[0].calls, R = n => res[named.indexOf(n)], s = n => R(n).status === '0x1', err = n => (s(n) ? '' : ' :: ' + JSON.stringify(R(n).error).slice(0, 160));
const U = n => BigInt(R(n).returnData);
const hypeTo = (n, who) => (R(n).logs || []).filter(l => l.address.toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' && ('0x' + l.topics[2].slice(26)).toLowerCase() === who.toLowerCase()).reduce((a, l) => a + BigInt(l.data), 0n);

ok(s('deploy'), 'contract deployed' + err('deploy'));
ok(!s('wrong'), 'an order on the wrong side of the price is refused');
ok(s('place1'), 'buy order placed with HYPE (no-hook pool)' + err('place1'));
const refund = hypeTo('place1', O);
ok(refund > eth('0.9') && refund < eth('1.1'), `unused HYPE refunded: ${fmt(refund)}`);
ok(s('place2'), 'sell order placed with MONTRA' + err('place2'));
ok(s('place3'), 'sell order placed with ELYORA on the Montra pool (Montra\'s hook)' + err('place3'));
ok(!s('early'), 'settling before the price crossed is refused');
ok(s('swap'), 'MONTRA sell through Uniswap\'s Universal Router' + err('swap'));
ok(I.decodeFunctionResult('crossed', R('crossed').returnData)[0] === true, 'the price moved through order 1');
ok(s('settle'), 'the bot settled what was ready (orders 2 and 3 skipped)' + err('settle'));
const g = I.decodeFunctionResult('getOrder', R('get1').returnData);
ok(g[2] === true && g[7] > 0n && g[6] === 0n, `order 1 settled: holds ${fmt(g[7])} MONTRA and no HYPE`);
ok(!s('xClaim') && !s('xCancel'), 'someone else cannot claim or cancel your order');
const got = U('mAfter') - U('mBefore');
ok(s('claim') && got > 0n, `owner claimed ${fmt(got)} MONTRA` + err('claim'));
ok(U('owed') === (got + U('owed')) * 100n / 10000n, `exactly 1% booked for Elyora: ${fmt(U('owed'))} MONTRA`);
ok(!s('again'), 'claiming twice is refused');
ok(s('proto') && U('feeAfter') - U('feeBefore') === U('owed'), 'protocol fee went only to FEE_TO, someone else triggered it');
const back = U('m2After') - U('m2Before');
ok(s('cancel2') && back >= eth('1000') - 10n, `cancelled MONTRA order returned ${fmt(back)} MONTRA, no fee` + err('cancel2'));
const backE = U('e2After') - U('e2Before');
ok(s('cancel3') && backE >= eth('1000000') - 10n, `cancelled ELYORA order on the Montra pool returned ${fmt(backE)} ELYORA (${eth('1000000') - backE} wei short from Uniswap rounding)` + err('cancel3'));
console.log(`    gas: place ${Number(R('place1').gasUsed).toLocaleString()}, settle ${Number(R('settle').gasUsed).toLocaleString()}, claim ${Number(R('claim').gasUsed).toLocaleString()}`);
process.exit(fails ? 1 : 0);
