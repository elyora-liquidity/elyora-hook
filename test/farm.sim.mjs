// Run: npm run sim:farm   (needs the Elysium RPC; one eth_simulateV1 run, nothing is sent)
// Elyora Farm with the real ELYORA token on Elysium: deploy, stake, rewards over a week (with a dust top-up in the
// middle that must not push the end back), claim, withdraw, and the rules that protect stakes.
import { createRequire } from 'module';
import fs from 'fs';
const { ethers } = createRequire(import.meta.url)('ethers');
const { createChain } = await import('./lib/chain.mjs');
const P = createChain(ethers).provider, enc = ethers.AbiCoder.defaultAbiCoder();
const A_ = JSON.parse(fs.readFileSync(new URL('../out/ElyoraFarm.json', import.meta.url), 'utf8'));
const V = new ethers.Interface(A_.abi);
const ELY = ethers.getAddress('0x335D0E915af9d11489b8502FE980aCd5660C7796');
let fails = 0; const ok = (c, m) => { if (!c) fails++; console.log(c ? '  ✓' : '  ✗', m); };
const hex = v => '0x' + BigInt(v).toString(16), eth = ethers.parseEther, fmt = v => Number(ethers.formatEther(v)).toLocaleString('en-US', { maximumFractionDigits: 6 });

const [D, A, B, X, F] = Array.from({ length: 5 }, () => ethers.Wallet.createRandom().address);
const farm = ethers.getCreateAddress({ from: D, nonce: 0 });
// ELYORA keeps balances in namespaced storage (same layout the Stakes simulation uses)
const NS = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n, w32 = v => ethers.toBeHex(v, 32);
const balS = a => ethers.keccak256(enc.encode(['address', 'uint256'], [a, NS]));
const allowS = (a, sp) => ethers.keccak256(enc.encode(['address', 'bytes32'], [sp, ethers.keccak256(enc.encode(['address', 'uint256'], [a, NS + 1n]))]));
const startA = eth('3000000'), startB = eth('1000000');
const overrides = {
  [D]: { balance: hex(eth('10')) }, [A]: { balance: hex(eth('10')) }, [B]: { balance: hex(eth('10')) }, [X]: { balance: hex(eth('10')) }, [F]: { balance: hex(eth('100')) },
  [ELY]: { stateDiff: { [balS(A)]: w32(startA), [balS(B)]: w32(startB) } },
};
const erc = new ethers.Interface(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const call = (from, to, data, value = 0n) => ({ from, to, data, value: hex(value), gas: hex(3_000_000) });
const f = (fn, args = [], from = D, value = 0n) => call(from, farm, V.encodeFunctionData(fn, args), value);
const tokBal = a => call(D, ELY, erc.encodeFunctionData('balanceOf', [a]));

const T = (await P.getBlock('latest')).timestamp + 12, DAY = 86400;
const named = [], N = (name, c) => { named.push(name); return c; };
const blocks = [
  { blockOverrides: { time: hex(T) }, stateOverrides: overrides, calls: [
    N('deploy', { from: D, data: A_.bytecode + enc.encode(['address'], [ELY]).slice(2), gas: hex(5_000_000) }),
    N('token', f('stakingToken')),
    N('approveA', call(A, ELY, erc.encodeFunctionData('approve', [farm, ethers.MaxUint256]))),
    N('approveB', call(B, ELY, erc.encodeFunctionData('approve', [farm, ethers.MaxUint256]))),
    N('stakeA', f('stake', [eth('3000000')], A)),
    N('stakeB', f('stake', [eth('1000000')], B)),
    N('farmTok', tokBal(farm)),
    N('zero', f('stake', [0], A)),
    N('rewards', f('addRewards', [], F, eth('7'))),
    N('end0', f('periodFinish')),
  ] },
  { blockOverrides: { time: hex(T + 2 * DAY) }, calls: [
    N('dust', f('addRewards', [], X, 604800n)),               // smaller than what is left: the end must stay
    N('end1', f('periodFinish')),
    N('steal', f('withdraw', [1], X)),                         // X has no stake: refused
    N('tooMuch', f('withdraw', [eth('1000001')], B)),          // more than B staked: refused
  ] },
  { blockOverrides: { time: hex(T + 7 * DAY + 60) }, calls: [
    N('earnedA', f('earned', [A])), N('earnedB', f('earned', [B])), N('left', f('rewardLeft')),
    N('claimA', f('claim', [], A)),
    N('exitB', f('exit', [], B)),
    N('withdrawA', f('withdraw', [eth('3000000')], A)),
    N('tokA', tokBal(A)), N('tokB', tokBal(B)), N('farmTok2', tokBal(farm)), N('total', f('totalStaked')),
  ] },
];
const res = (await P.send('eth_simulateV1', [{ blockStateCalls: blocks, validation: false, traceTransfers: true }, 'latest'])).flatMap(b => b.calls);
const R = n => res[named.indexOf(n)], st = n => R(n).status === '0x1', u = n => BigInt(R(n).returnData), err = n => (st(n) ? '' : ' :: ' + JSON.stringify(R(n).error).slice(0, 160));
const hypeTo = (n, who) => (R(n).logs || []).filter(l => l.address.toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' && ('0x' + l.topics[2].slice(26)).toLowerCase() === who.toLowerCase()).reduce((s, l) => s + BigInt(l.data), 0n);
const near = (a, b, tol) => (a > b ? a - b : b - a) <= tol;

ok(st('deploy'), 'farm deployed for ELYORA' + err('deploy'));
ok(st('token') && ethers.getAddress('0x' + R('token').returnData.slice(26)) === ELY, 'staking token is ELYORA');
ok(st('stakeA') && st('stakeB'), 'two stakers staked real ELYORA' + err('stakeA') + err('stakeB'));
ok(u('farmTok') === eth('4000000'), `the farm holds exactly what was staked (${fmt(u('farmTok'))} ELYORA)`);
ok(!st('zero'), 'staking 0 is refused');
ok(st('rewards'), '7 HYPE added as rewards' + err('rewards'));
ok(st('dust') && u('end1') === u('end0'), 'a dust top-up two days in does not move the end of the stream' + err('dust'));
ok(!st('steal'), 'someone with no stake cannot withdraw');
ok(!st('tooMuch'), 'a staker cannot withdraw more than they staked');
const eA = u('earnedA'), eB = u('earnedB'), total = eth('7') + 604800n;
ok(near(eA + eB, total, 10n ** 9n) && u('left') === 0n, `the whole week was paid out: ${fmt(eA)} + ${fmt(eB)} HYPE, nothing left to stream`);
ok(near(eA * 1000n / (eA + eB), 750n, 1n), 'split 3:1, the same as the stakes');
ok(st('claimA') && hypeTo('claimA', A) === eA, `A claimed ${fmt(hypeTo('claimA', A))} HYPE` + err('claimA'));
ok(st('exitB') && hypeTo('exitB', B) === eB && u('tokB') === startB, 'B left in one transaction with every ELYORA and its HYPE' + err('exitB'));
ok(st('withdrawA') && u('tokA') === startA, 'A withdrew every ELYORA' + err('withdrawA'));
ok(u('farmTok2') === 0n && u('total') === 0n, 'the farm holds no ELYORA once everyone has left');

console.log(fails ? `\n${fails} failed` : '\nall passed');
process.exit(fails ? 1 : 0);
