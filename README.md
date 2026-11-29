# Elyora contracts

Smart contracts for [Elyora](https://elyora.io), the swap and LP app on Kinetiq's Elysium (chain 99901), built on Uniswap v4.

Everything Elyora runs today (swap, liquidity shapes, limit orders closed from Portfolio, one-coin deposits, Elyora Pools) uses Uniswap's own contracts, with no Elyora contract in between. This repository holds the first Elyora contracts. They are written here in the open and tested here, and **none of them goes live before an independent audit**. The audit report will be published in this repository.

> **Status: work in progress. Nothing here is deployed.** Do not send funds to any address claiming to be one of these contracts until it is listed under [Deployed addresses](#deployed-addresses) and announced by [@ElyoraLP](https://x.com/ElyoraLP).

## Contracts

| Contract | What it does | Status |
|---|---|---|
| `ElyoraFarm` | Stake a token, earn HYPE streamed over 7 days. Used to pay HYPE rewards to Elyora Stakes | Written, tested on a local chain |
| `ElyoraHook` | Uniswap v4 hook: market-following fees, launch protection, limit orders that close themselves | Written, tested by simulation against the live Elysium PoolManager |
| Elyora Stakes vault | Deposit HYPE or ELYORA, the vault holds a wide position in the ELYORA / HYPE Elyora Pool, trading fees compound, HYPE rewards on top | Being written |
| Order manager | Limit orders on any pool (including Montra pools), settled automatically when the price crosses | Planned |

## Elyora Stakes (being written)

- **Deposit one coin.** HYPE or ELYORA. The vault swaps the right part and adds both sides as a wide position in the ELYORA / HYPE Elyora Pool. No LP tokens to handle.
- **Where rewards come from.**
  1. Trading fees from that pool. Every swap through it, including arbitrage against the Montra pool, pays the pool fee to the vault.
  2. HYPE top-ups from Elyora: part of the ELYORA creator fees from Montra and part of Elyora's own revenue (such as the 1% fee on filled limit orders). Paid through `ElyoraFarm`, streamed over 7 days.
  Nothing is minted to pay rewards. There is no fixed or promised rate: rewards follow real volume and real top-ups.
- **Fee.** Elyora keeps 4% of the trading fees the vault collects, hard-capped in the contract: it can be lowered, never raised. Nothing is taken from deposits, withdrawals or HYPE top-ups.
- **No lock-up.** Withdraw any time, as both coins or as one.
- **Risk.** It is a liquidity position, so its mix of ELYORA and HYPE changes with the price (impermanent loss).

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

1. Open Remix, create a file and paste [`flat/ElyoraHook.flat.sol`](flat/ElyoraHook.flat.sol) or [`flat/ElyoraFarm.flat.sol`](flat/ElyoraFarm.flat.sol).
2. Solidity compiler tab: version `0.8.24`, Advanced configurations: optimization on, 200 runs, EVM version `shanghai`, and tick **Use configuration file** or set `"viaIR": true`.
3. Compile.

These contracts are not audited. Do not deploy them to mainnet with real funds. The hook also needs a CREATE2 deployment to an address ending in `0x20C0`, which a plain Remix deploy does not do.

## Tests

```
npm install
npm test        # ElyoraFarm on a local chain (ganache)
npm run sim     # ElyoraHook against the live Elysium PoolManager with eth_simulateV1 (nothing is sent)
```

Latest simulation of the hook (MONTRA / HYPE pool created on the hook, liquidity through Uniswap's PositionManager, swaps through Uniswap's Universal Router):

- launch fee 25% at the first block, 18.8% after 30 s, base fee 0.3% after the window
- a direct `initialize` on the hook and an order on the wrong side of the price are refused
- the order filled inside the swap; claim paid the owner and exactly 1% to Elyora; a second claim is refused
- a cancelled order returned its tokens (1 wei short from rounding); unused HYPE sent with an order was refunded
- swap gas with one order filled: about 349k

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
