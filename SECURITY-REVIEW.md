# Internal security review

**This is not an audit.** It is the review done by the team that wrote the code, published so anyone can check it. An independent audit has been requested, and its report will be added to this repository.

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
- **ElyoraHook gas (open, must be fixed before deployment).** `afterSwap` walks every range a swap crosses, one tick spacing at a time, with no upper bound. A swap that moves the price across many ranges can run out of gas, which would block large swaps in that pool. ElyoraHook is not deployed; it will be changed to visit only ranges that hold orders before it is.
- **Tokens that return nothing from `transfer`.** ElyoraOrders expects `transfer` to return `true`. An order that buys a token which returns nothing (old USDT style) could be placed but never claimed or cancelled, because paying it out reverts. The website checks the bought token before placing an order and refuses such tokens; a direct contract call is not protected.
- **Keeper griefing.** Anyone can place an order on a pool whose token or hook makes `settle` revert or burn gas. The contract is unaffected, but a keeper that settles in one batch would stall. The Elyora keeper dry-runs every batch, retries one order at a time when a batch fails, gives up on an order after 3 failures (its owner can still settle or cancel), and refuses any settle that would cost more than 600k gas per order.

## Second pass (30 November 2026)

A second full read of all four contracts after deployment, looking for ways to take funds that are not the caller's. Nothing was found that lets anyone move another user's deposits, orders, rewards or the protocol fees. Points checked, among others:

- ElyoraStakes: fees are collected before any position changes, so a new deposit never earns fees from before it; the reward stream pauses with nothing staked; every payout is rounded down; a user receiving HYPE mid-call can reach the PoolManager but no Elyora state that is still to be updated.
- ElyoraOrders: each order is its own position (salt = id); a hook on the order's pool can only change the deltas of that order's own call, and any negative delta it creates makes the whole call revert; native HYPE for a new order only comes from that call's `msg.value`; `unlockCallback` only accepts the PoolManager, which only calls back the contract that unlocked it.
- Both contract addresses have hook permission bits set by chance. A pool could be initialised with either as its hook, but every hook call would hit a function that does not exist and revert, so such a pool cannot be used for anything.

Findings: the three items marked above under known limits (hook gas, non-standard tokens, keeper griefing).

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

- Deployed on Elysium as a beta: ElyoraStakes `0xd3F3d7423215F05DCC9880Ea639443337A33a696`, ElyoraOrders `0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd`, both verified.
- Beta cap on ElyoraStakes (about 200 HYPE of total deposits at deployment).
- Independent audit before the cap is raised substantially.
- Bug reports: see [SECURITY.md](SECURITY.md).
