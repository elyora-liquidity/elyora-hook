# Reporting a security issue

Please report privately first. Do not open a public issue for a vulnerability.

- **GitHub:** use "Report a vulnerability" on the Security tab of this repository (private vulnerability reporting).
- **X:** DM [@ElyoraLP](https://x.com/ElyoraLP) and ask for a private channel. Do not post details publicly.

Include the contract or page, what an attacker can do, and the steps or a test that shows it. We reply as fast as we can, fix it, and credit you in [SECURITY-REVIEW.md](SECURITY-REVIEW.md) unless you prefer not to be named.

## In scope

- Live contracts on Elysium (chain 99901): ElyoraStakes `0x8f66554Ad5329A7c2C4cF763173E2Ab4475bdB12` (and the previous ElyoraStakes `0xd3F3d7423215F05DCC9880Ea639443337A33a696`, open for withdrawals), ElyoraFarm `0x263c8C73C35DEEDd0A50995E020CeeC04DbbdC96`, ElyoraOrders `0xFF9EfB93355364697D14Bdd9Fe89d09C2e5509Fd`.
- The code in this repository, including contracts that are not deployed yet (ElyoraHook).
- The website elyora.io and the Elyora keeper bot.

## Not in scope

- Uniswap v4 itself, Montra, Kinetiq or Elysium infrastructure: report those to their teams.
- Issues that need a compromised wallet, or social engineering of users.

Known limits are listed in [SECURITY-REVIEW.md](SECURITY-REVIEW.md).
