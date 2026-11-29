# Elyora contracts

Smart contracts for [Elyora](https://elyora.io), the swap and LP app on Kinetiq's Elysium (chain 99901), built on Uniswap v4.

Everything Elyora runs today (swap, liquidity shapes, limit orders closed from Portfolio, one-coin deposits, Elyora Pools) uses Uniswap's own contracts, with no Elyora contract in between. This repository holds the first Elyora contracts. They are written here in the open and tested here, and **none of them goes live before an independent audit**. The audit report will be published in this repository.

> **Status: work in progress. Nothing here is deployed.** Do not send funds to any address claiming to be one of these contracts until it is listed under [Deployed addresses](#deployed-addresses) and announced by [@ElyoraLP](https://x.com/ElyoraLP).

## Contracts

| Contract | What it does | Status |
|---|---|---|
| `ElyoraFarm` | Stake any token, earn HYPE streamed over 7 days (a standalone reward contract) | Written, tested on a local chain |
| `ElyoraHook` | Uniswap v4 hook: market-following fees, launch protection, limit orders that close themselves | Written, tested by simulation against the live Elysium PoolManager |
| `ElyoraStakes` | Deposit HYPE, ELYORA or both. The vault holds one wide position in the ELYORA / HYPE Elyora Pool (1%, no hook). Earn its trading fees plus HYPE rewards | Written, tested by simulation against the live Elysium PoolManager |
| `ElyoraOrders` | Limit orders on any v4 pool, including Montra pools. Settled by the Elyora bot (or anyone) once the price crosses, then claimed. 1% of what the order bought | Written, tested by simulation against the live Elysium PoolManager |

## ElyoraStakes

One vault for ELYORA. Deposit **HYPE, ELYORA or both**. The vault holds a single wide (full-range) Uniswap v4 position in the plain ELYORA / HYPE Elyora Pool for everyone, and your share is the liquidity you added.

**What you earn**
1. **Trading fees** on your share, in HYPE and ELYORA. Every swap through the pool pays the pool fee, including arbitrage against the Montra pool.
2. **HYPE rewards.** Anyone can add HYPE with `addRewards()`. Elyora sends part of the ELYORA creator fees from Montra and part of its own revenue. Each top-up is streamed over 7 days.

Nothing is minted to pay rewards. There is no fixed or promised rate.

**Who can touch what** (enforced by the code)

| Balance | Who can move it |
|---|---|
| Your position | Only you, with `withdraw` |
| Your fees and rewards | Only you, with `claim` (also paid out on `withdraw`) |
| Protocol fees | `claimProtocolFees()` can be called by anyone, and always sends to `FEE_TO` |

There is no owner, admin, pause, upgrade or rescue function. `FEE_TO` (`0x710E3b690eBc703A166e4754783C49937F4F4121`, the ELYORA creator wallet) has exactly two extra powers, and neither touches deposits or rewards:
- `lowerFee`: lower the protocol fee. It starts at 4% of trading fees and can never go above that.
- `raiseCap`: raise the beta cap on total deposits. It can never be lowered.

**Fees**
| Action | Fee |
|---|---|
| Deposit, withdraw, claim | 0 |
| Trading fees the vault collects | 4% to `FEE_TO` (can only go down) |
| HYPE rewards | 0 |

**Protections**
- Every deposit and withdrawal takes a minimum from the caller (`minLiquidity`, `min0`, `min1`), so a moved price cannot fill it badly.
- Fees already earned in the pool are collected and booked before any position changes, so a new deposit never takes fees earned before it.
- The vault creates its own pool on the first two-coin deposit, at the Montra ELYORA pool's live price, in the same transaction. One-coin deposits are refused until then. A one-coin withdrawal never swaps into an empty pool; it pays both coins instead.
- Beta cap on total liquidity until the audit.

**Risk.** It is a liquidity position: the mix of ELYORA and HYPE changes with the price (impermanent loss).

## ElyoraOrders

Limit orders on any Uniswap v4 pool, including Montra pools.

- **Place**: one tick range that holds only what you sell, above the price to sell currency0, below it to sell currency1. Selling HYPE: send it as value, the rest is refunded.
- **Fill**: as the price trades through the range, the order converts and earns the pool's fees.
- **Settle**: once the price has moved all the way through, anyone can call `settle` (the Elyora bot does it automatically). The liquidity leaves the pool, so the order cannot undo itself.
- **Claim**: the owner takes everything the order holds, minus 1% of what it bought.
- **Cancel**: before settlement, any time. 1% of any part already bought; nothing if nothing filled.

Every order is its own position, so orders never share funds. Only the owner can claim or cancel. Protocol fees are booked per currency and can only be paid to `FEE_TO`. No owner, admin, pause or upgrade.

## ElyoraFarm

Stake a token and earn HYPE.

- Anyone can add HYPE with `addRewards()` or a plain transfer. Each top-up is spread evenly over the next 7 days together with what was still left.
- Your share is your stake divided by everything staked, for the time you were staked. Claim whenever you like.
- Withdraw any amount at any time. No fee, no lock-up.
- **No owner.** No admin, no pause, no upgrade, and no function that can move staked tokens anywhere except back to their owner.
- If nothing is staked, the stream pauses and continues from where it stopped once someone stakes, so no rewards are lost.

Accounting follows the widely used Synthetix `StakingRewards` model, with two changes: rewards are paid in the native coin (HYPE), and the stream pauses while nothing is staked.

## ElyoraHook

A Uniswap v4 hook for new Elyora Pools.

**1. Every router can still trade through it.** The hook never changes swap amounts (no return-delta permissions) and takes no cut of swaps. It only sets the LP fee for each swap, which v4 routers already support. All swap fees go to the pool's LPs.

**2. Fees that follow the market.**

| Part | Rule |
|---|---|
| Base fee | Chosen when the pool is created: 0.05%, 0.3%, 1%, 2% or 5% |
| Launch | 25% in the first block of a new pool, falling in a straight line to the normal fee over 2 minutes, so snipers pay the LPs |
| Fast moves | +0.001% for every 0.01% the price moved within the last minute, at most +2% |
| Cap | Never above 10% after the launch window |

All limits are constants in the code.

**3. Limit orders that close themselves.** An order is one tick range that holds only what you sell. When a swap pushes the price all the way through it, the hook takes that liquidity out of the pool inside the same swap, so a filled order cannot undo itself. Claim the result whenever you like. Cancel any time before it fills. Elyora's fee is 1% of what the order bought, taken at claim. Nothing else is charged.

**4. Pools only through the hook.** `createPool` is the only way to open a pool on this hook. A direct `PoolManager.initialize` with this hook is refused.

Permissions: `beforeInitialize`, `beforeSwap`, `afterSwap`. The deployed address must end in the bits `0x20C0` (found with a CREATE2 salt).

## Read and compile in Remix

Single-file versions for [Remix](https://remix.ethereum.org) and explorer verification are in [`flat/`](flat). They compile to the same bytecode as `src/`.

1. Open Remix, create a file and paste [`flat/ElyoraStakes.flat.sol`](flat/ElyoraStakes.flat.sol), [`flat/ElyoraOrders.flat.sol`](flat/ElyoraOrders.flat.sol), [`flat/ElyoraHook.flat.sol`](flat/ElyoraHook.flat.sol) or [`flat/ElyoraFarm.flat.sol`](flat/ElyoraFarm.flat.sol).
2. Solidity compiler tab: version `0.8.24`, turn on **Use a configuration file** and use the `remix.config.json` from [DEPLOY.md](DEPLOY.md) (optimizer 200, viaIR, shanghai).
3. Compile.

These contracts are not audited. Do not deploy them to mainnet with real funds. The hook also needs a CREATE2 deployment to an address ending in `0x20C0`, which a plain Remix deploy does not do.

## Tests

```
npm install
npm test        # ElyoraFarm on a local chain (ganache)
npm run sim     # ElyoraStakes, ElyoraOrders and ElyoraHook against the live Elysium PoolManager with eth_simulateV1 (nothing is sent)
```

Latest simulation of ElyoraStakes (plain ELYORA / HYPE pool created in the simulation at the Montra price, vault deployed, swaps through Uniswap's Universal Router):

- deposits with both coins, HYPE only and ELYORA only; unused amounts refunded; a deposit below the caller's minimum is refused
- after a week of trades and 7 HYPE of rewards: claim paid fees in both coins plus rewards; one-coin withdrawal to HYPE worked
- someone without a position cannot withdraw; only `FEE_TO` can lower the fee or raise the cap; the fee cannot be raised
- protocol fees went only to `FEE_TO`, even when someone else triggered the claim
- the last staker out asked for one coin: no swap into the empty pool, both coins returned, nothing stuck
- after everyone left, no meaningful tokens remained in the vault; the beta cap refused an oversized deposit until raised
- gas: deposit both ~375k, HYPE only ~287k, claim ~344k, withdraw to HYPE ~299k

Latest simulation of ElyoraOrders:

- buy order placed with HYPE on the MONTRA / HYPE 1% pool, unused HYPE refunded; an order on the wrong side of the price is refused
- settling before the price crossed is refused; after a swap through the Universal Router the bot settled it and skipped orders that were not ready
- the owner claimed the MONTRA it bought and exactly 1% was booked for Elyora; others cannot claim or cancel it; claiming twice is refused
- protocol fees went only to `FEE_TO`; a cancelled order returned its tokens with no fee
- an order on the Montra ELYORA pool (Montra's own hook) was placed and cancelled
- gas: place ~268k, settle ~189k, claim ~103k

Latest simulation of the hook (MONTRA / HYPE pool created on the hook, liquidity through Uniswap's PositionManager, swaps through Uniswap's Universal Router):

- launch fee 25% at the first block, 18.8% after 30 s, base fee 0.3% after the window
- a direct `initialize` on the hook and an order on the wrong side of the price are refused
- the order filled inside the swap; claim paid the owner and exactly 1% to Elyora; a second claim is refused
- a cancelled order returned its tokens (1 wei short from rounding); unused HYPE sent with an order was refunded
- swap gas with one order filled: about 349k

## Deployment and review

- [DEPLOY.md](DEPLOY.md): step-by-step deployment with Remix, including every constructor value.
- [SECURITY-REVIEW.md](SECURITY-REVIEW.md): internal review, issues found and fixed, known limits. Not an audit.

## Trust rules

- Source is public from the first commit, with tests.
- No contract goes live before an independent audit, and the report is published here.
- Deployed contracts are verified on the Elysium explorer and listed below.
- No upgradeable proxies. A new version is a new contract that users choose to move to.
- No admin function can move user funds. Fee limits are constants or can only go down.
- Before deployment, the fee recipient becomes a multisig.

## Deployed addresses

None yet.

## License

MIT
