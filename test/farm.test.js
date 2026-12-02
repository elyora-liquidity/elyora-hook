// Elyora Farm: run with `npm test` (compiles first). Local chain via ganache, nothing touches a real network.
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const ganache = require('ganache');
const { ethers } = require('ethers');
const art = n => require(`../out/${n}.json`);

const E = ethers.parseEther, DAY = 86400, WEEK = 7 * DAY;
let gp, provider, signers, deployer, alice, bob, carol, funder;
let tok, st;

async function deploy(name, signer, ...args) {
  const { abi, bytecode } = art(name);
  const c = await new ethers.ContractFactory(abi, bytecode, signer).deploy(...args);
  await c.waitForDeployment(); return c;
}
const w = p => p.then(t => t.wait());
async function travel(sec) { await provider.send('evm_increaseTime', [sec]); await provider.send('evm_mine', []); }
const bal = a => provider.getBalance(a);
// HYPE actually received by a claim (balance change plus gas paid)
async function claimed(signer) {
  const b0 = await bal(signer.address);
  const rc = await w(st.connect(signer).claim(G));
  return (await bal(signer.address)) - b0 + rc.gasUsed * rc.gasPrice;
}
const near = (a, b, tol, msg) => assert.ok((a > b ? a - b : b - a) <= tol, `${msg}: ${ethers.formatEther(a)} vs ${ethers.formatEther(b)}`);
const DUST = E('0.000001');
// ganache under-estimates gas for these calls (the estimate runs out by a hair), so send a fixed limit
const G = { gasLimit: 1_000_000 };

before(async () => {
  gp = ganache.provider({ logging: { quiet: true }, wallet: { totalAccounts: 6, defaultBalance: 1e6 }, chain: { hardfork: 'shanghai' } });
  provider = new ethers.BrowserProvider(gp);
  signers = await Promise.all([0, 1, 2, 3, 4].map(i => provider.getSigner(i)));
  [deployer, alice, bob, carol, funder] = signers;
});
after(() => gp.disconnect());
beforeEach(async () => {
  tok = await deploy('TestToken', deployer);
  st = await deploy('ElyoraFarm', deployer, await tok.getAddress());
  for (const s of [alice, bob, carol]) {
    await w(tok.mint(s.address, E('100000000')));
    await w(tok.connect(s).approve(await st.getAddress(), ethers.MaxUint256));
  }
});

test('one staker earns the whole week of rewards', async () => {
  await w(st.connect(alice).stake(E('1000000'), G));
  await w(st.connect(funder).addRewards({ ...G, value: E('10') }));
  await travel(WEEK + 10);
  near(await claimed(alice), E('10'), DUST, 'alice');
});

test('rewards split by stake size and time', async () => {
  await w(st.connect(alice).stake(E('3000000'), G));
  await w(st.connect(bob).stake(E('1000000'), G));
  await w(st.connect(funder).addRewards({ ...G, value: E('8') }));
  await travel(WEEK / 2);
  await w(st.connect(bob).withdraw(E('1000000'), G)); // bob leaves halfway
  await travel(WEEK);
  const a = await claimed(alice), b = await claimed(bob);
  near(b, E('1'), E('0.001'), 'bob: 1/4 of the first half');
  near(a, E('7'), E('0.001'), 'alice: 3/4 of the first half + all of the second');
});

test('stream pauses while nobody is staked, nothing is lost', async () => {
  await w(st.connect(funder).addRewards({ ...G, value: E('7') }));
  await travel(3 * DAY); // nobody staked
  await w(st.connect(alice).stake(E('1'), G));
  await travel(WEEK + 10);
  near(await claimed(alice), E('7'), DUST, 'alice gets all 7 HYPE');
});

test('pause after the stream would have ended still keeps the rest', async () => {
  await w(st.connect(alice).stake(E('1000'), G));
  await w(st.connect(funder).addRewards({ ...G, value: E('7') }));
  await travel(2 * DAY);
  await w(st.connect(alice).withdraw(E('1000'), G)); // ~2 HYPE earned, ~5 HYPE of stream left
  await travel(12 * DAY); // well past the original end, nobody staked
  near(await st.rewardLeft(), E('5'), E('0.001'), 'rewardLeft while paused');
  await w(st.connect(bob).stake(E('1000'), G));
  await travel(WEEK);
  near(await claimed(alice), E('2'), E('0.001'), 'alice');
  near(await claimed(bob), E('5'), E('0.001'), 'bob gets the paused rest');
});

test('topping up rolls what was left into a new 7-day stream', async () => {
  await w(st.connect(alice).stake(E('1000'), G));
  await w(st.connect(funder).addRewards({ ...G, value: E('7') }));
  await travel(4 * DAY);
  await w(st.connect(funder).addRewards({ ...G, value: E('4') })); // 3 left + 4 new = 7 over the next week
  near((await st.rewardRate()) * BigInt(WEEK), E('7'), E('0.001'), 'new stream size');
  await travel(WEEK + 10);
  near(await claimed(alice), E('11'), E('0.001'), 'alice gets everything');
});

test('a smaller top-up joins the current stream and keeps its end', async () => {
  await w(st.connect(alice).stake(E('1000'), G));
  await w(st.connect(funder).addRewards({ ...G, value: E('7') }));
  const end = await st.periodFinish();
  await travel(2 * DAY);
  await w(st.connect(funder).addRewards({ ...G, value: E('1') })); // ~5 left, 1 added: same end, faster
  assert.equal(await st.periodFinish(), end);
  near((await st.rewardRate()) * (end - BigInt((await provider.getBlock('latest')).timestamp)), E('6'), E('0.001'), 'rest of the stream');
  await travel(5 * DAY + 10);
  near(await claimed(alice), E('8'), E('0.001'), 'alice gets everything by the original end');
});

test('dust top-ups every day cannot delay rewards', async () => {
  await w(st.connect(alice).stake(E('1000'), G));
  await w(st.connect(funder).addRewards({ ...G, value: E('7') }));
  const end = await st.periodFinish();
  for (let d = 0; d < 6; d++) {
    await travel(DAY);
    await w(st.connect(carol).addRewards({ ...G, value: 604800n })); // the smallest top-up the old code accepted
    assert.equal(await st.periodFinish(), end, `day ${d + 1}: end moved`);
  }
  await travel(DAY + 10);
  near(await claimed(alice), E('7'), E('0.001'), 'alice is paid in full by day 7'); // the old code had paid 4.62 by then
});

test('a smaller top-up while nobody is staked keeps the paused rest', async () => {
  await w(st.connect(alice).stake(E('1000'), G));
  await w(st.connect(funder).addRewards({ ...G, value: E('7') }));
  await travel(2 * DAY);
  await w(st.connect(alice).withdraw(E('1000'), G)); // ~5 left, paused
  await travel(10 * DAY);
  await w(st.connect(funder).addRewards({ ...G, value: E('1') }));
  near(await st.rewardLeft(), E('6'), E('0.001'), 'paused rest plus the top-up');
  await w(st.connect(bob).stake(E('1000'), G));
  await travel(WEEK);
  near(await claimed(bob), E('6'), E('0.001'), 'bob');
  near(await claimed(alice), E('2'), E('0.001'), 'alice');
});

test('a plain HYPE transfer is a reward top-up', async () => {
  await w(st.connect(alice).stake(E('1000'), G));
  await w(funder.sendTransaction({ ...G, to: await st.getAddress(), value: E('3') }));
  await travel(WEEK + 10);
  near(await claimed(alice), E('3'), DUST, 'alice');
});

test('never owes more HYPE than it holds (many users, random actions)', async () => {
  const addr = await st.getAddress(); let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const users = [alice, bob, carol];
  for (let i = 0; i < 25; i++) {
    const u = users[rnd(3)], act = rnd(5);
    const staked = await st.balanceOf(u.address);
    if (act === 0) await w(st.connect(u).stake(E(String(1 + rnd(5000000))), G));
    else if (act === 1 && staked > 0n) await w(st.connect(u).withdraw(staked / BigInt(1 + rnd(3)), G));
    else if (act === 2) await w(st.connect(u).claim(G));
    else if (act === 3) await w(st.connect(funder).addRewards({ ...G, value: E(String(1 + rnd(20))) / 10n }));
    await travel(rnd(2 * DAY));
    let owed = 0n; for (const x of users) owed += await st.earned(x.address);
    const held = await bal(addr);
    assert.ok(owed + (await st.rewardLeft()) <= held + 10n ** 9n, `step ${i}: owed ${owed} + left > held ${held}`);
  }
  // everyone can leave with their full stake
  for (const u of users) {
    const s = await st.balanceOf(u.address), t0 = await tok.balanceOf(u.address);
    await w(st.connect(u).exit(G));
    assert.equal(await tok.balanceOf(u.address), t0 + s);
  }
  assert.equal(await st.totalStaked(), 0n);
});

test('withdraw is always open, and only your own stake', async () => {
  await w(st.connect(alice).stake(E('500'), G));
  await assert.rejects(w(st.connect(bob).withdraw(E('1'), G)));
  await assert.rejects(w(st.connect(alice).withdraw(E('501'), G)));
  await w(st.connect(alice).withdraw(E('500'), G));
  assert.equal(await tok.balanceOf(alice.address), E('100000000'));
});

test('re-entering on the HYPE payout does not pay twice', async () => {
  const r = await deploy('Reenterer', deployer, await st.getAddress(), await tok.getAddress());
  await w(tok.mint(await r.getAddress(), E('1000')));
  await w(r.go(E('1000'), G));
  await w(st.connect(funder).addRewards({ ...G, value: E('7') }));
  await travel(DAY);
  await assert.rejects(w(r.attack(1, G)), 'claim inside claim');
  await assert.rejects(w(r.attack(2, G)), 'withdraw inside claim');
  assert.equal(await bal(await r.getAddress()), 0n);
});

test('zero amounts are refused', async () => {
  await assert.rejects(w(st.connect(alice).stake(0, G)));
  await assert.rejects(w(st.connect(alice).withdraw(0, G)));
  await assert.rejects(w(st.connect(funder).addRewards({ ...G, value: 0 })));
});
