# Internal security review

**This is not an audit.** It is the review done by the team that wrote the code, published so anyone can check it, plus the findings of an external review by HEY Research Lab (see below). A full independent audit has been requested, and its report will be added to this repository.

Scope: `ElyoraStakes`, `ElyoraOrders`, `ElyoraHook`, `ElyoraFarm`, `src/v4/V4.sol` at the commit that adds this file.

## Method

- Line-by-line read against a checklist: access control, reentrancy, external calls, native currency handling, rounding, overflow, price manipulation, sandwiching, griefing, Uniswap v4 lock and delta rules, hook permission bits.
- Simulations against the **live Uniswap v4 PoolManager on Elysium** with `eth_simulateV1` (nothing sent): `test/stakes.sim.mjs`, `test/orders.sim.mjs`, `test/hook.sim.mjs`. They create pools at real prices, trade through Uniswap's Universal Router, and check every rule that protects funds.
- Local-chain tests for `ElyoraFarm` (`test/farm.test.js`), including a random sequence of actions that checks the contract never owes more than it holds.

## Who can move what

| Contract | User funds | Protocol fees | Special powers |
|---|---|---|---|
| ElyoraStakes | Only the depositor (`withdraw`, `claim`) | Booked separately, `claimProtocolFees` always pays `FEE_TO` | `FEE_TO`: lower the fee (max 4%, never up), raise the beta cap (never down) |
| ElyoraOrders | Only the order owner (`claim`, `cancel`); `settle` only moves an order's liquidity into the same order | Booked per currency, always paid to `FEE_TO` | None |
| ElyoraHook | Only the order owner | Sent to `FEE_TO` at claim | None; fee limits are constants |
| ElyoraFarm | Only the staker | None | None |

No contract has an owner, admin, pause, upgrade or rescue function.

## Issues found and fixed during development

| # | Contract | Issue | Fix |
|---|---|---|---|
| 1 | ElyoraFarm | Rewards could be lost if nobody was staked until after the stream ended | The stream pauses while nothing is staked and restarts from where it stopped |
| 2 | ElyoraHook | The order-placing path could have spent HYPE held for other orders | HYPE for a new order only comes from that call's `msg.value`, checked in the callback |
| 3 | ElyoraHook | Pool settings were never stored, because v4 skips a hook's own callbacks | `createPool` stores them itself; `afterInitialize` permission dropped |
| 4 | All | The reentrancy lock started at 0 in some setups and blocked calls | Lock treats 0 and 1 as free, 2 as locked |
| 5 | ElyoraStakes | A one-coin withdrawal into an empty pool counted unswapped tokens as swapped, leaving them stuck | Only what the pool actually took counts as swapped, and no swap is made into an empty pool |
| 6 | ElyoraStakes | Same swap rule for one-coin deposits | Same fix |
| 7 | ElyoraFarm | Every top-up restarted a 7-day stream with what was left, so anyone could send a dust top-up each day and keep pushing rewards back (the Synthetix original has the same behaviour). On a local chain, daily top-ups of 604,800 wei left a staker with 4.62 of 7 HYPE on day 7, paid in full only around day 14. Nothing was lost, only delayed | A top-up smaller than what is left is added to the current stream and keeps its end; only a top-up at least as large starts a new 7-day stream. `test/farm.test.js` replays the daily dust top-ups and checks the staker is paid in full by day 7 |

## Known limits and accepted risks

- **No pause.** By design nobody can freeze or move funds. If a bug is found, users withdraw themselves; there is no emergency switch.
- **Sandwiching.** One-coin deposits and withdrawals swap inside the pool. Every call takes a minimum (`minLiquidity`, `min0`, `min1`), and the app must set it from a fresh quote with slippage. Calls with a minimum of 0 are exposed.
- **Price of the new pool.** ElyoraStakes creates its pool during the first `depositBoth`, at the live price of the Montra ELYORA pool, in the same transaction. Someone who moved the Montra price inside the same block could start the pool at a wrong price at the first depositor's expense; that costs them the Montra pool's fees on both legs. The first deposit should be small.
- **Impermanent loss.** ElyoraStakes is a full-range liquidity position.
- **Rewards depend on usage.** HYPE rewards come from top-ups; trading fees from volume. There is no fixed rate.
- **Settlement of limit orders.** An order in ElyoraOrders is protected only once someone calls `settle` after the price crosses it. Until then it can partly undo itself if the price returns. The Elyora bot settles orders; anyone else can too.
- **Hooked pools.** ElyoraOrders works with any pool. A pool's own hook may charge or block liquidity changes; the Montra ELYORA pool was tested (place and cancel worked, 6 wei rounding).
- **Rounding.** Uniswap rounds deposits up and withdrawals down by a few wei. Fee accounting rounds down, so small dust can remain in the contracts.
- **Tokens.** Built for standard ERC-20 tokens such as ELYORA and MONTRA. Fee-on-transfer or rebasing tokens are not supported.
- **`FEE_TO` is a single wallet.** If its key were lost or stolen, only unclaimed protocol fees and the two powers above (lower the fee, raise the cap) would be affected, never deposits.
- **ElyoraHook gas (fixed in the source, not deployed).** `afterSwap` used to walk every range a swap crossed, one tick spacing at a time, with no upper bound. It now keeps a bitmap of the ranges that hold open orders (256 ranges per word, like Uniswap's tick bitmap) and only visits those, and pools on the hook need a tick spacing of at least 10. In the simulation a swap across about 5,000 ranges with one order went from 14.5M gas to 492k gas (`test/hookfees.sim.mjs`).
- **Who creates hook pools.** `createPool` is open to anyone, so the first caller for a pair and tick spacing sets that pool's base fee and starting price. The app should only list pools that Elyora created or reviewed. (Low, noted by HEY Research Lab.)
- **Tokens that return nothing from `transfer`.** ElyoraOrders expects `transfer` to return `true`. An order that buys a token which returns nothing (old USDT style) could be placed but never claimed or cancelled, because paying it out reverts. The website checks the bought token before placing an order and refuses such tokens; a direct contract call is not protected.
- **Keeper griefing.** Anyone can place an order on a pool whose token or hook makes `settle` revert or burn gas. The contract is unaffected, but a keeper that settles in one batch would stall. The Elyora keeper dry-runs every batch, retries one order at a time when a batch fails, gives up on an order after 3 failures (its owner can still settle or cancel), and refuses any settle that would cost more than 600k gas per order.

## Second pass (30 November 2026)

A second full read of all four contracts after deployment, looking for ways to take funds that are not the caller's. Nothing was found that lets anyone move another user's deposits, orders, rewards or the protocol fees. Points checked, among others:

- ElyoraStakes: fees are collected before any position changes, so a new deposit never earns fees from before it; the reward stream pauses with nothing staked; every payout is rounded down; a user receiving HYPE mid-call can reach the PoolManager but no Elyora state that is still to be updated.
- ElyoraOrders: each order is its own position (salt = id); a hook on the order's pool can only change the deltas of that order's own call, and any negative delta it creates makes the whole call revert; native HYPE for a new order only comes from that call's `msg.value`; `unlockCallback` only accepts the PoolManager, which only calls back the contract that unlocked it.
- Both contract addresses have hook permission bits set by chance. A pool could be initialised with either as its hook, but every hook call would hit a function that does not exist and revert, so such a pool cannot be used for anything.

Findings: the three items marked above under known limits (hook gas, non-standard tokens, keeper griefing).

This pass missed the issue below in ElyoraStakes: the first point above holds for fees earned before a deposit, but not for the fee the deposit's own swap pays.

## ElyoraFarm review (2 December 2026)

ElyoraFarm was not part of the HEY Research Lab review. This is the team's own review, done before deployment. It is deployed at `0x263c8C73C35DEEDd0A50995E020CeeC04DbbdC96` (verified on the explorer; compiled with viaIR off, optimizer 200, shanghai). The deployed bytecode itself passed the 15 simulation checks and the 20 random-action runs below; the viaIR build passes them too.

- **Read against the checklist.** No owner, admin, pause or rescue function. Every function that changes state is `nonReentrant`, and state is updated before any transfer (`claim` zeroes the reward before sending HYPE; `withdraw` lowers the stake before sending tokens). `exit` is `withdraw` then `claim`, each locked on its own. Worst-case products stay near 1e57, far under 2^256 (about 1e77). Rewards flow per second, so staking right before a top-up and leaving right after earns only for the seconds staked; staking and leaving in one block earns nothing.
- **One finding, fixed before deployment** (item 7 above): repeated dust top-ups could push the end of the reward stream back.
- **Random actions on Elysium's own EVM** (`test/farm.fuzz.sim.mjs`, `eth_simulateV1`, nothing sent): 20 runs of 90 steps (1,800 actions) with the real ELYORA token, each step in its own block with an exact timestamp. Actions: stake, withdraw, claim, exit, top-ups from 604,800 wei to 50 HYPE (by `addRewards` and by plain transfer), jumps from 1 second to 3 days, and stretches with nobody staked. After every step, exact to the wei: the sum of stakes equals `totalStaked` and the farm's ELYORA balance; HYPE in equals HYPE paid (`RewardPaid` events) plus HYPE held; what is owed plus what is still to stream never exceeds the HYPE held; a top-up smaller than what is left never moves the end; nothing streams while nobody is staked. At the end every staker leaves with their whole stake and exactly what `earned` showed. All 20 runs pass; the most rounding dust left in a run was about 6.2 million wei (0.0000000000062 HYPE). A first version of this test on a local ganache chain gave false alarms: ganache's view calls and block times drift with the wall clock, so it could not check balances to the wei. The checks moved to `eth_simulateV1`, where every call in a block reads the same timestamp.
- **The real ELYORA token on Elysium** (`test/farm.sim.mjs`, `eth_simulateV1`, nothing sent): deploy, two stakers, 7 HYPE over a week with a dust top-up after two days, claim, exit, withdraw. The week is paid out in full, split 3:1 like the stakes, the dust top-up leaves the end in place, nobody can withdraw more than their own stake, and the farm holds no ELYORA once everyone has left. 15 of 15 checks pass.

Known limits, specific to ElyoraFarm:
- HYPE rewards are paid with a plain call. A staker that is a contract which refuses HYPE cannot `claim` or `exit`, but can still `withdraw` its stake. Nobody else is affected.
- ELYORA sent to the contract with a plain transfer instead of `stake` is not counted for anyone and cannot be recovered (there is no rescue function). HYPE sent with a plain transfer counts as a reward top-up.
- Built for a plain ERC-20 such as ELYORA: a token that takes a fee when it is sent out, or that rebases, is not supported.
- Rounding leaves dust: under one week's worth of wei per top-up (the reward rate is rounded down) plus a few wei per update.

## External review: HEY Research Lab (1 December 2026)

HEY Research Lab reviewed `ElyoraHook`, `src/v4/V4.sol`, `ElyoraStakes` and `ElyoraOrders` at commit `23e2f80`, as one of their free reviews, and reported privately (GitHub advisory GHSA-h542-v2v4-r3fj) with a proof for each finding on a fork of Elysium, then re-tested the fixes at `5b130eb`. Thank you.

Both findings come from the same Uniswap v4 rule: `modifyLiquidity` returns the principal **plus the fees the position earned since its last change**, and the code treated it as principal only. Neither finding lets anyone take deposits, orders or rewards.

| # | Contract | Severity | Issue | Status |
|---|---|---|---|---|
| H-1 | ElyoraStakes (live) | Medium | In a one-coin deposit the vault swaps in its own pool first. That swap's 1% fee accrues to the vault's position, and the `modifyLiquidity` that follows returned it inside the delta, so it was refunded to the depositor instead of being booked for the stakers and `FEE_TO`. A one-coin deposit followed by a two-coin withdrawal worked as a swap with no LP fee (0.90% better than a swap in the proof). | Fixed: fees are collected again right after the deposit's swap, before liquidity is added. Re-tested by HEY Research Lab at `5b130eb` and deployed as the updated contract `0x8f66554Ad5329A7c2C4cF763173E2Ab4475bdB12`. The previous contract `0xd3F3d7423215F05DCC9880Ea639443337A33a696` cannot be changed or paused; it stays open for withdrawals and claims, and the website sends new stakes to the updated contract. |
| H-2 | ElyoraHook (not deployed) | Medium | `place` added liquidity to an epoch's shared position without accounting for the fees that position had earned. A positive fee amount was never taken, so `place` reverted (`CurrencyNotSettled`) once the price had traded into an open range and back out; otherwise the new order paid less, taking fees that belonged to the orders already there. | Fixed: fees returned by every add, removal and fill are booked per order (fee per unit of liquidity, with a debt per order), so each order gets the fees earned while it was in the range. New orders pay principal only. Re-tested by HEY Research Lab at `5b130eb`. |

Lower-severity notes from the same review: open `createPool` (listed under known limits), the `afterSwap` loop (fixed, see above), and dust-sized one-coin deposits on ElyoraStakes reverting when their swap fee exceeded the principal of one currency (no longer possible with the H-1 fix, which collects that fee before liquidity is added). ElyoraOrders: nothing Medium or higher.

Regression tests: `test/stakes.sim.mjs` checks that the swap fee of HYPE-only and ELYORA-only deposits is booked for stakers and `FEE_TO`; `test/hookfees.sim.mjs` replays the H-2 proof (it fails on the old code with `CurrencyNotSettled` and passes on the new code) and checks that the first order keeps its fees.

### Follow-up on the H-1 fix (GHSA-fc2r-w97m-7x24)

Reported privately by ngominhtam1998 on commit `1406248`, before the updated ElyoraStakes was deployed. Thank you.

The H-1 fix collects the swap fee before liquidity is added, but a depositor who already had a stake was brought up to date before that collection and synced after it, so the share of that fee earned by their existing stake was never credited and stayed in the vault. It only affected someone staking again with one coin, and only the fixed code, before it was deployed. HEY Research Lab re-tested it at `5b130eb`: the stranded amount in their proof went from 0.0236 HYPE to 1 wei of rounding. Fixed by crediting the depositor right after that fee is collected and before their new liquidity counts (`_accrue` after `_collectFees` in `_deposit`). `test/stakes.sim.mjs` now has an existing staker stake again with one coin and checks that their share of the fee is credited (it was 0 before the fix).

## Off-chain review

The website and the keeper are part of what users trust, so they were reviewed too.

**Website (elyora.io, static, served by Netlify)**
- Every transaction is simulated against the chain before the wallet is asked to sign; a call that would revert is stopped with a readable reason.
- Slippage minimums come from on-chain simulation or a fresh quote. Stake deposits refuse to send if the expected result cannot be read. One-coin withdrawals refuse to send if the swap cannot be quoted, instead of sending with a minimum that only covers half the position.
- Approvals are for the exact amount (plus 1% for rounding), to the Elyora contract that spends them, never unlimited.
- ethers.js is served from the site itself (pinned file, `assets/vendor/ethers-6.13.4.min.js`, sha256 `562de2cf…70c2`), not from a CDN.
- No inline scripts or inline event handlers. Security headers on every page: a Content-Security-Policy that only allows scripts from the site and lists every host the site talks to, `frame-ancestors 'none'` and `X-Frame-Options: DENY` (no clickjacking), `nosniff`, a strict referrer policy, HSTS, and a Permissions-Policy that turns off camera, microphone, location and payments.
- Limit orders refuse tokens Elyora Orders could not pay out (see above).

**Bot and API (Railway)**
- The keeper key only pays gas for `settleMany`, which can only move an order's liquidity into the same order. It holds a small amount of HYPE and nothing else. Telegram alerts read public chain data only.
- The API only stores public notes (plays, raids, linked X handles). Writes need a wallet signature that is checked, with the signer's positions read from chain. Request bodies are capped at 8 KB, plays are limited per wallet per day, and every IP is limited to 600 requests and 30 writes a minute.

## Beta

- Deployed on Elysium as a beta: ElyoraStakes `0x8f66554Ad5329A7c2C4cF763173E2Ab4475bdB12` (updated after the review; the previous `0xd3F3d7423215F05DCC9880Ea639443337A33a696` stays open for withdrawals and claims), ElyoraOrders `0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd`, all verified.
- Beta cap on ElyoraStakes (about 200 HYPE of total deposits at deployment).
- Independent audit before the cap is raised substantially.
- Bug reports: see [SECURITY.md](SECURITY.md).
