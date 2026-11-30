# Internal security review

**This is not an audit.** It is the review done by the team that wrote the code, published so anyone can check it. An independent audit is still planned, and its report will be added to this repository.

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
- **ElyoraHook gas.** `afterSwap` checks every range a swap crosses; a very large price move costs more gas for that swap.

## Beta

- Deployed on Elysium as a beta: ElyoraStakes `0xd3F3d7423215F05DCC9880Ea639443337A33a696`, ElyoraOrders `0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd`, both verified.
- Beta cap on ElyoraStakes (about 200 HYPE of total deposits at deployment).
- Independent audit before the cap is raised substantially.
- Bug reports: contact @ElyoraLP on X.
