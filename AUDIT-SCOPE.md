# Audit scope

What we are asking reviewers to look at, in order of priority.

## 1. Live contracts (hold user funds)

| Contract | Lines | Address (Elysium, chain 99901) |
|---|---|---|
| `src/ElyoraStakes.sol` | ~480 | `0x8f66554Ad5329A7c2C4cF763173E2Ab4475bdB12` (previous: `0xd3F3d7423215F05DCC9880Ea639443337A33a696`) |
| `src/ElyoraOrders.sol` | ~260 | `0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd` |
| `src/v4/V4.sol` (shared types and math) | ~120 | |

Both are verified on the explorer. Compiler: solc 0.8.24, optimizer 200 runs, viaIR, EVM shanghai.

Main questions:
- Can anyone take or lock funds that are not theirs (deposits, rewards, orders, protocol fees)?
- Is the fee and reward accounting in ElyoraStakes exact, and can the contract ever owe more than it holds?
- Can a malicious pool, hook or token used with ElyoraOrders affect other orders?
- Are the Uniswap v4 lock, delta and settle rules followed on every path?

## 2. Not deployed yet

| Contract | Lines | Notes |
|---|---|---|
| `src/ElyoraHook.sol` | ~390 | Dynamic fees and limit orders filled inside `afterSwap`. Known issue: the `afterSwap` loop has no upper bound (see SECURITY-REVIEW.md). |
| `src/ElyoraFarm.sol` | ~170 | Stake ELYORA, earn HYPE. Synthetix model with three changes: native HYPE rewards, the stream pauses while nobody is staked, and a top-up smaller than what is left cannot push the end of the stream back. Not part of the HEY Research Lab review yet. |

## 3. Off-chain

- Website (elyora.io): transaction building, slippage minimums, approvals, price sources, CSP and headers. Source on request.
- Keeper bot: settles crossed orders through `settleMany` with a small gas wallet, sends Telegram alerts. Source on request.

## Material

- [SECURITY-REVIEW.md](SECURITY-REVIEW.md): internal review, fixed issues and known limits.
- `test/`: simulations against the live Elysium PoolManager (`eth_simulateV1`) and local tests.
- [DEPLOY.md](DEPLOY.md): deployment parameters.
