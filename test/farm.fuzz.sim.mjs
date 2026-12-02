// Run: npm run sim:farmfuzz   (needs the Elysium RPC; eth_simulateV1 only, nothing is sent)
// Elyora Farm with random actions on Elysium's own EVM, each step in its own block with an exact timestamp:
// stake, withdraw, claim, exit, top-ups from 604,800 wei to 50 HYPE (addRewards and plain transfers), jumps from
// 0 s to 3 days, and stretches with nobody staked. Every view in a block reads the same timestamp, so the checks
// are exact to the wei. After every step:
//   - the sum of stakes equals totalStaked and the farm's ELYORA balance
//   - HYPE in = HYPE paid (RewardPaid events) + HYPE held
//   - owed (earned of everyone) + still to stream (rewardLeft) <= HYPE held
//   - a top-up smaller than what is left does not move the end of the stream
//   - nothing streams while nobody is staked
// At the end everyone leaves with their whole stake. SEEDS and STEPS (per seed, default 90: the RPC caps the gas one simulation may use at about 50M).
import { createRequire } from 'module';
import fs from 'fs';
const { ethers } = createRequire(import.meta.url)('ethers');
const { createChain } = await import('./lib/chain.mjs');
const P = createChain(ethers).provider, enc = ethers.AbiCoder.defaultAbiCoder();
const A_ = JSON.parse(fs.readFileSync(new URL('../out/ElyoraFarm.json', import.meta.url), 'utf8'));
const V = new ethers.Interface(A_.abi);
const ELY = ethers.getAddress('0x335D0E915af9d11489b8502FE980aCd5660C7796');
const hex = v => '0x' + BigInt(v).toString(16), eth = ethers.parseEther;
const NS = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n, w32 = v => ethers.toBeHex(v, 32);
const balS = a => ethers.keccak256(enc.encode(['address', 'uint256'], [a, NS]));
// a one-line helper: returns the native balance of the address in its calldata (PUSH1 0 CALLDATALOAD BALANCE ... RETURN)
const BAL = '0x00000000000000000000000000000000000ba1a5', BAL_CODE = '0x600035316000526020' + '6000f3';
const erc = new ethers.Interface(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const DAY = 86400, WEEK = 7 * DAY;

async function runSeed(SEED, STEPS) {
  let seed = (SEED * 2654435761) % 2147483647 || 1;
  const rnd = n => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const D = ethers.Wallet.createRandom().address, FUND = ethers.Wallet.createRandom().address;
  const users = Array.from({ length: 4 }, () => ethers.Wallet.createRandom().address);
  const farm = ethers.getCreateAddress({ from: D, nonce: 0 });
  const START = eth('1000000000');
  const overrides = { [D]: { balance: hex(eth('10')) }, [FUND]: { balance: hex(eth('100000')) }, [BAL]: { code: BAL_CODE },
    [ELY]: { stateDiff: Object.fromEntries(users.map(u => [balS(u), w32(START)])) } };
  for (const u of users) overrides[u] = { balance: hex(eth('10')) };
  const call = (from, to, data, value = 0n, gas = 400_000) => ({ from, to, data, value: hex(value), gas: hex(gas) });
  const f = (fn, args = [], from = D, value = 0n) => call(from, farm, V.encodeFunctionData(fn, args), value);
  const vw = (fn, args = []) => call(D, farm, V.encodeFunctionData(fn, args), 0n, 60_000);
  const views = () => [...users.map(u => vw('earned', [u])), ...users.map(u => vw('balanceOf', [u])), vw('rewardLeft'), vw('totalStaked'), vw('periodFinish'),
    call(D, ELY, erc.encodeFunctionData('balanceOf', [farm]), 0n, 60_000), call(D, BAL, enc.encode(['address'], [farm]), 0n, 30_000)];
  const NV = users.length * 2 + 5;

  // the plan: actions are chosen here, with a plain model of the stakes (exact, it is just addition)
  const T0 = (await P.getBlock('latest')).timestamp + 12;
  const blocks = [{ blockOverrides: { time: hex(T0) }, stateOverrides: overrides, calls: [
    { from: D, data: A_.bytecode + enc.encode(['address'], [ELY]).slice(2), gas: hex(5_000_000) },
    ...users.map(u => call(u, ELY, erc.encodeFunctionData('approve', [farm, ethers.MaxUint256]))) ] }];
  const stakeOf = Object.fromEntries(users.map(u => [u, 0n])), wallet = Object.fromEntries(users.map(u => [u, START]));
  const meta = []; let t = T0, added = 0n;
  const amounts = [1n, 7n, 10n ** 9n, eth('0.001'), eth('1'), eth('1000'), eth('1000000'), eth('300000000')];
  for (let step = 0; step < STEPS; step++) {
    t += [1, 1, 60, 3600, DAY, 3 * DAY][rnd(6)];
    const u = users[rnd(users.length)], act = rnd(10), calls = [], m = { step, act, topup: 0n, plain: false, emptied: false };
    if (act <= 2) { let a = amounts[rnd(amounts.length)]; if (a > wallet[u]) a = wallet[u]; if (a > 0n) { calls.push(f('stake', [a], u)); stakeOf[u] += a; wallet[u] -= a; m.kind = 'stake'; } }
    else if (act === 3 && stakeOf[u] > 0n) { const a = rnd(3) === 0 ? stakeOf[u] : (stakeOf[u] / BigInt(2 + rnd(5)) || stakeOf[u]); calls.push(f('withdraw', [a], u)); stakeOf[u] -= a; wallet[u] += a; m.kind = 'withdraw'; }
    else if (act === 4) { calls.push(f('claim', [], u)); m.kind = 'claim'; }
    else if (act === 5 && stakeOf[u] > 0n) { calls.push(f('exit', [], u)); wallet[u] += stakeOf[u]; stakeOf[u] = 0n; m.kind = 'exit'; }
    else if (act === 6 || act === 7) {
      const v = [604800n, 604801n, 10n ** 12n, eth('0.01'), eth('1'), eth('50')][rnd(6)];
      calls.push(f('periodFinish'), f('rewardLeft'), f('totalStaked')); // before
      calls.push(act === 6 ? f('addRewards', [], FUND, v) : call(FUND, farm, '0x', v));
      m.kind = 'topup'; m.topup = v; m.plain = act === 7; added += v;
    } else if (act === 8 && rnd(4) === 0) {
      for (const x of users) if (stakeOf[x] > 0n) { calls.push(f('withdraw', [stakeOf[x]], x)); wallet[x] += stakeOf[x]; stakeOf[x] = 0n; }
      m.kind = 'everyoneLeaves'; m.emptied = true;
    } else m.kind = 'wait';
    m.nAct = calls.length; m.stakes = { ...stakeOf };
    blocks.push({ blockOverrides: { time: hex(t) }, calls: [...calls, ...views()] });
    meta.push(m);
  }
  // the end: let every stream finish, then everyone leaves
  t += 10 * WEEK;
  blocks.push({ blockOverrides: { time: hex(t) }, calls: [...users.map(u => f('earned', [u])), ...users.map(u => f('exit', [], u)), ...views()] });

  const out = await P.send('eth_simulateV1', [{ blockStateCalls: blocks, validation: false, traceTransfers: true }, 'latest']);
  const errs = [], ok = (c, msg) => { if (!c) errs.push(msg); };
  const big = r => BigInt(r.returnData);
  const paidIn = c => c.logs.map(l => { try { return V.parseLog(l); } catch { return null; } }).filter(e => e && e.name === 'RewardPaid').reduce((s, e) => s + e.args[1], 0n);
  ok(out[0].calls[0].status === '0x1', 'deploy');
  let paid = 0n, addedSoFar = 0n, prevLeft = null, prevStaked = null, topups = 0n;
  for (let i = 0; i < meta.length; i++) {
    const m = meta[i], cs = out[i + 1].calls, act = cs.slice(0, m.nAct), v = cs.slice(m.nAct);
    for (const c of act) { ok(c.status === '0x1', `step ${i} (${m.kind}): a call reverted ${JSON.stringify(c.error || '').slice(0, 120)}`); paid += paidIn(c); }
    if (m.kind === 'topup') {
      addedSoFar += m.topup; topups++;
      const [pf0, left0, st0] = act.slice(0, 3).map(big);
      if (st0 > 0n && m.topup < left0) ok(big(v[NV - 3]) === pf0, `step ${i}: a top-up of ${m.topup} wei, smaller than the ${left0} left, moved the end`);
    }
    const owed = v.slice(0, users.length).reduce((s, c) => s + big(c), 0n), stakes = v.slice(users.length, 2 * users.length).map(big);
    const left = big(v[NV - 5]), total = big(v[NV - 4]), farmTok = big(v[NV - 2]), held = big(v[NV - 1]);
    ok(stakes.reduce((s, x) => s + x, 0n) === total && total === farmTok, `step ${i}: stakes ${total} / token balance ${farmTok}`);
    users.forEach((u, k) => ok(stakes[k] === m.stakes[u], `step ${i}: stake of user ${k} is ${stakes[k]}, expected ${m.stakes[u]}`));
    ok(addedSoFar === paid + held, `step ${i}: HYPE in ${addedSoFar} != paid ${paid} + held ${held}`);
    ok(owed + left <= held, `step ${i} (${m.kind}): owes ${owed} + streams ${left} > holds ${held} by ${owed + left - held}`);
    if (m.kind === 'wait' && prevStaked === 0n && total === 0n && prevLeft !== null) ok(left === prevLeft, `step ${i}: ${prevLeft - left} wei streamed while nobody was staked`);
    prevLeft = left; prevStaked = total;
  }
  const end = out[out.length - 1].calls, earnedEnd = end.slice(0, users.length).map(big), exits = end.slice(users.length, 2 * users.length);
  exits.forEach((c, k) => { ok(c.status === '0x1', `final exit of user ${k} reverted`); const got = paidIn(c); paid += got; ok(got === earnedEnd[k], `user ${k} was paid ${got}, earned showed ${earnedEnd[k]}`); });
  const ve = end.slice(2 * users.length), held = big(ve[NV - 1]), left = big(ve[NV - 5]);
  ok(big(ve[NV - 4]) === 0n && big(ve[NV - 2]) === 0n, 'the farm holds no ELYORA at the end');
  ok(added === paid + held, 'HYPE in = paid + held at the end');
  const dust = held - left;
  ok(dust >= 0n && dust <= topups * BigInt(WEEK) + BigInt(STEPS) * 16n, `dust at the end: ${dust} wei`);
  return { errs, steps: STEPS, topups, added, paid, left, dust };
}

const SEEDS = (process.env.SEEDS || Array.from({ length: 20 }, (_, i) => i + 1).join(',')).split(',').map(Number), STEPS = Math.min(100, Number(process.env.STEPS || 90));
let fails = 0;
for (const s of SEEDS) {
  const r = await runSeed(s, STEPS);
  if (r.errs.length) { fails++; console.log(`  ✗ seed ${s}: ${r.errs.length} problems`); r.errs.slice(0, 6).forEach(e => console.log('     ', e)); }
  else console.log(`  ✓ seed ${s}: ${r.steps} steps, ${r.topups} top-ups, ${ethers.formatEther(r.added)} HYPE in, ${ethers.formatEther(r.paid)} paid, ${ethers.formatEther(r.left)} paused, ${r.dust} wei dust`);
}
console.log(fails ? `\n${fails} seeds failed` : '\nall seeds passed');
process.exit(fails ? 1 : 0);
