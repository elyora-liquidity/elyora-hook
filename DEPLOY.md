# Deploying with Remix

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

Check: the `ElyoraStakes` bytecode must start with `61018034620002a657601f62002fc4`. If it starts with `6101806040526101906003`, viaIR is off.

Deploy tab: **Environment: Injected Provider - MetaMask**, MetaMask on Elysium.

## 1. ElyoraOrders (limit orders)

File `flat/ElyoraOrders.flat.sol`, contract `ElyoraOrders`. **No constructor arguments.** Click Deploy.

## 2. The ELYORA / HYPE Elyora Pool (1%, no hook)

ElyoraStakes needs this pool to exist. Pool id: `0x81d060e57432f0c48d3bb01b9731063e827d5c3507d55384634d373992b76f5f`.

Create it **right before the first deposit**, at the current market price (ask for a fresh `sqrtPriceX96`, the price moves).

In Remix, create `PoolManagerInit.sol`:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
interface IPoolManagerInit { function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24 tick); }
```

Compile it, pick `IPoolManagerInit`, and use **At Address** with the PoolManager `0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1`. Call `initialize` with:

- `key`: `["0x0000000000000000000000000000000000000000","0x335D0E915af9d11489b8502FE980aCd5660C7796",10000,201,"0x0000000000000000000000000000000000000000"]`
- `sqrtPriceX96`: the fresh value

## 3. ElyoraStakes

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

`FEE_TO` can raise the cap later with `raiseCap` (never lower it).

## 4. First deposit

One-coin deposits are refused while the pool is empty, so the first deposit uses `depositBoth(tokenAmount, minLiquidity)` with HYPE as value. Anyone can make it.

## 5. Verify on the explorer

Verify each contract with the same flattened file and settings: Solidity `v0.8.24`, optimization **yes**, runs **200**, EVM **shanghai**, **viaIR on**. For ElyoraStakes, paste the ABI-encoded constructor arguments (Remix shows them in the deploy transaction input after the bytecode).

## 6. List the addresses

Add the addresses to the README under *Deployed addresses* and to elyora.io/docs, then announce them from @ElyoraLP. Until then nobody should send funds to any address claiming to be these contracts.

## Not deployed for now

- `ElyoraHook`: needs a CREATE2 deployment to an address ending in `0x20C0`. Not needed for Stakes or limit orders.
- `ElyoraFarm`: standalone reward contract. ElyoraStakes has its own HYPE rewards, so it is not needed.
