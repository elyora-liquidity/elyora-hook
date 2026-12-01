# Deploying with Remix

> Done on Elysium: ElyoraOrders at `0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd`, ElyoraStakes v1 at `0xd3F3d7423215F05DCC9880Ea639443337A33a696`, both verified. See the README for details. This guide stays as the record of how they were deployed.

## ElyoraStakes v2 (the fix for GHSA-h542-v2v4-r3fj)

Same steps and the **same constructor arguments** as v1 (section 2 below), with `flat/ElyoraStakes.flat.sol` as it is now. Check that the bytecode starts with `6101a034620002cc57601f620031dd` (v1 started with `...31bb`).

v2 joins the pool v1 already uses (ELYORA / HYPE, 1%, tick spacing 201), so no pool is created and one-coin deposits work from the first stake once there is liquidity. Both vaults are separate positions in that pool and share its trading fees by liquidity.

Moving over: stakers withdraw from v1 (their fees and rewards are paid out with the withdrawal) and stake in v2. Nobody can move funds for them, and v1 keeps working for withdrawals and claims forever. HYPE rewards should only be added to v2 from then on.

Network: **Elysium**, chain id 99901. All three contracts have no owner, so the deploying wallet gets no powers. The only special address is `FEE_TO` (`0x710E3b690eBc703A166e4754783C49937F4F4121`), written into the code.

## 0. Compiler settings (Remix)

Turn on **Use a configuration file** in the Solidity Compiler tab and put this in `remix.config.json`:

```json
{
  "solidity-compiler": {
    "language": "Solidity",
    "settings": {
      "optimizer": { "enabled": true, "runs": 200 },
      "viaIR": true,
      "evmVersion": "shanghai",
      "outputSelection": { "*": { "": ["ast"], "*": ["abi", "metadata", "devdoc", "userdoc", "storageLayout", "evm.legacyAssembly", "evm.bytecode", "evm.deployedBytecode", "evm.methodIdentifiers", "evm.gasEstimates", "evm.assembly"] } }
    }
  }
}
```

Paste the files from [`flat/`](flat) and compile. In the **CONTRACT** list pick the Elyora contract, not the helper libraries.

Check: the `ElyoraStakes` bytecode must start with `6101a034620002cc57601f620031bb`. If it starts with `6101806040526101906003`, viaIR is off.

Deploy tab: **Environment: Injected Provider - MetaMask**, MetaMask on Elysium.

## 1. ElyoraOrders (limit orders)

File `flat/ElyoraOrders.flat.sol`, contract `ElyoraOrders`. **No constructor arguments.** Click Deploy.

## 2. ElyoraStakes

File `flat/ElyoraStakes.flat.sol`, contract `ElyoraStakes`. Constructor arguments:

| Argument | Value | Meaning |
|---|---|---|
| `token_` | `0x335D0E915af9d11489b8502FE980aCd5660C7796` | ELYORA |
| `fee_` | `10000` | 1% pool fee (Elyora Pool tier) |
| `tickSpacing_` | `201` | Elyora Pool 1% tier |
| `tickLower_` | `-887214` | full range |
| `tickUpper_` | `887214` | full range |
| `sqrtLower_` | `4307602066` | sqrt price at -887214 |
| `sqrtUpper_` | `1457214858774312118221083974347826403924209713314` | sqrt price at 887214 |
| `cap_` | `268633731859982720754620` | beta cap, about 200 HYPE of total deposits at the price when this was written |
| `priceSourcePoolId_` | `0x34aee1e951e6e564009de56b2685507dff7de289edb3d39808aa37f7c3193874` | the Montra ELYORA pool; its live price is used to create the vault's pool |

`FEE_TO` can raise the cap later with `raiseCap` (never lower it).

## 3. First deposit (creates the pool)

The ELYORA / HYPE Elyora Pool (1%, no hook, pool id `0x81d060e57432f0c48d3bb01b9731063e827d5c3507d55384634d373992b76f5f`) does not need to be created by hand. The first `depositBoth(tokenAmount, minLiquidity)`, with HYPE as value, creates it at the Montra pool's live price and deposits in the same transaction, so there is no gap for anyone to trade against a stale price.

Approve the vault for the ELYORA amount first. One-coin deposits are refused until this first deposit is in. Anyone can make it.

## 4. Verify on the explorer

Verify each contract with the same flattened file and settings: Solidity `v0.8.24`, optimization **yes**, runs **200**, EVM **shanghai**, **viaIR on**. For ElyoraStakes, paste the ABI-encoded constructor arguments (Remix shows them in the deploy transaction input after the bytecode).

## 5. List the addresses

Add the addresses to the README under *Deployed addresses* and to elyora.io/docs, then announce them from @ElyoraLP. Until then nobody should send funds to any address claiming to be these contracts.

## Not deployed for now

- `ElyoraHook`: needs a CREATE2 deployment to an address ending in `0x20C0`. Not needed for Stakes or limit orders.
- `ElyoraFarm`: standalone reward contract. ElyoraStakes has its own HYPE rewards, so it is not needed.
