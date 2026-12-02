# Elyora contracts

Smart contracts for [Elyora](https://elyora.io), the swap and LP app on Kinetiq's Elysium (chain 99901), built on Uniswap v4.

Swaps, liquidity shapes, one-coin deposits and Elyora Pools use Uniswap's own contracts, with no Elyora contract in between. Elyora Stakes and limit orders use the Elyora contracts in this repository. They are written and tested in the open, verified on the explorer, and live as a capped beta. An independent audit is planned before the beta cap is raised substantially, and its report will be published here.

> **Status: ElyoraStakes and ElyoraOrders are live on Elysium as a beta.** Only the addresses under [Deployed addresses](#deployed-addresses) are ours. ElyoraStakes deposits are capped during the beta; use small amounts.
>
> **Reviewed by HEY Research Lab, findings fixed and re-tested (Dec 2026).** Two Medium findings, one in ElyoraStakes and one in ElyoraHook (not deployed), plus a follow-up on the ElyoraStakes fix reported separately. All are fixed and listed in [SECURITY-REVIEW.md](SECURITY-REVIEW.md). This is a review of the code they read, not a full audit. ElyoraStakes now runs on an updated contract (`0x8f66554Ad5329A7c2C4cF763173E2Ab4475bdB12`); the previous one (`0xd3F3d7423215F05DCC9880Ea639443337A33a696`) stays open for withdrawals and claims until its stakers move over.

## Contracts

| Contract | What it does | Status |
|---|---|---|
| `ElyoraFarm` | Stake any token, earn HYPE streamed over 7 days (a standalone reward contract) | Deployed, [`0x263c8C73C35DEEDd0A50995E020CeeC04DbbdC96`](https://elysium.kinetiq.xyz/address/0x263c8C73C35DEEDd0A50995E020CeeC04DbbdC96), verified on the explorer. Own review only, not externally audited |
| `ElyoraHook` | Uniswap v4 hook: market-following fees, launch protection, limit orders that close themselves | Written and tested, not deployed |
| `ElyoraStakes` | Deposit HYPE, ELYORA or both. The vault holds one wide position in the ELYORA / HYPE Elyora Pool (1%, no hook). Earn its trading fees plus HYPE rewards | **Live (beta, capped)**, [✓ verified](https://elysium.kinetiq.xyz/address/0x8f66554Ad5329A7c2C4cF763173E2Ab4475bdB12?tab=contract). Previous contract open for withdrawals |
| `ElyoraOrders` | Limit orders on any v4 pool, including Montra pools. Settled by the Elyora bot (or anyone) once the price crosses, then claimed. 1% of what the order bought | **Live (beta)**, [✓ verified](https://elysium.kinetiq.xyz/address/0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd?tab=contract) |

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
- [AUDIT-SCOPE.md](AUDIT-SCOPE.md): what we ask outside reviewers to look at.
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately.

## Trust rules

- Source is public from the first commit, with tests.
- No contract goes live before an independent audit, and the report is published here.
- Deployed contracts are verified on the Elysium explorer and listed below.
- No upgradeable proxies. A new version is a new contract that users choose to move to.
- No admin function can move user funds. Fee limits are constants or can only go down.
- Before deployment, the fee recipient becomes a multisig.

## Deployed addresses

Elysium, chain id 99901. All are **verified** on the Elysium explorer: the code on chain is exactly the source in [`flat/`](flat) (the header comment of each flat file was written before its deployment and is kept as it was, so the source matches byte for byte) (solc 0.8.24, optimizer 200, viaIR, shanghai; the verified copies use Windows line endings, as saved by Remix, with identical content).

| Contract | Address | Source | Deployed |
|---|---|---|---|
| ElyoraStakes | [`0x8f66554Ad5329A7c2C4cF763173E2Ab4475bdB12`](https://elysium.kinetiq.xyz/address/0x8f66554Ad5329A7c2C4cF763173E2Ab4475bdB12) | [✓ Verified](https://elysium.kinetiq.xyz/address/0x8f66554Ad5329A7c2C4cF763173E2Ab4475bdB12?tab=contract) | block 14563220, tx `0xe6f6801d58675da09de1b111d47904f8f2ce641b2b2dcbb4dc708f520cbdd9e6`, from commit `5b130eb` |
| ElyoraStakes (previous) | [`0xd3F3d7423215F05DCC9880Ea639443337A33a696`](https://elysium.kinetiq.xyz/address/0xd3F3d7423215F05DCC9880Ea639443337A33a696) | [✓ Verified](https://elysium.kinetiq.xyz/address/0xd3F3d7423215F05DCC9880Ea639443337A33a696?tab=contract) | tx `0x4a9b7a98fca21016a67ef0d7de75a32e2feab4375e76e83156286ddd177e97ac`, from commit `23e2f80`. Open for withdrawals and claims; source in [`flat/deployed/`](flat/deployed) |
| ElyoraOrders | [`0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd`](https://elysium.kinetiq.xyz/address/0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd) | [✓ Verified](https://elysium.kinetiq.xyz/address/0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd?tab=contract) | block 13272671, tx `0x371c0eb4fa3f9f190dd9e9d51444b1c87b46259f6f4e0f4cba8e08e616e9e7de` |

ElyoraStakes constructor: ELYORA `0x335D0E915af9d11489b8502FE980aCd5660C7796`, fee 1%, tick spacing 201, full range (-887214 to 887214), beta cap `268633731859982720754620` (about 200 HYPE of total deposits at deployment), price source = the Montra ELYORA pool `0x34aee1e951e6e564009de56b2685507dff7de289edb3d39808aa37f7c3193874`. Its ELYORA / HYPE pool (`0x81d060e57432f0c48d3bb01b9731063e827d5c3507d55384634d373992b76f5f`) was created by the first two-coin deposit into the previous contract. The updated contract uses the same constructor values and the same pool.

All were deployed from the ELYORA creator wallet `0x710E3b690eBc703A166e4754783C49937F4F4121`, which is also `FEE_TO`. Neither contract gives the deployer any power.

Use them at [elyora.io/stakes](https://elyora.io/stakes) and from the limit-order option at [elyora.io/create](https://elyora.io/create).

## License

MIT
