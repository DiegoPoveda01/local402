# December 2026 sprint: mainnet without asking us

A sprint applied for through Stellar Instawards (Stellar Chile chapter), starting 2026-12-14. It follows the
[November sprint](november-sprint.md). Each deliverable lists the evidence that proves it is done, and every
mainnet transaction below was paid by the builder.

## Evidence

### D1: `exact` on mainnet through a facilitator that is not ours

`local402-server` 1.4.0 can run in exact-only mode, so a seller settles through any x402 facilitator with no
allowlist of ours. One 50 CLP payment went through OpenZeppelin's facilitator to an account on no allowlist:

| When (UTC) | Transaction |
| --- | --- |
| 2026-12-13 17:45 | [17a3ad77…3567eb6](https://stellar.expert/explorer/public/tx/17a3ad77682415eb44d688f438a2940681b9d1f881c94b8b3ffb5bc643567eb6) |

### D2: the November tools on mainnet

Testnet stays the default everywhere. Mainnet is chosen only by its exact name (`--mainnet`,
`NETWORK=stellar:pubnet`), and the limits stay low. The new guards and their tests:

- `create-local402 --mainnet` uses no Friendbot. It reads the seller, facilitator and optional buyer from the
  environment, and checks them on the ledger before it writes anything: the seller's USDC trustline (Circle's
  issuer only), at least 3 XLM on the facilitator, and the buyer's USDC against the quote.
  Tests: `packages/create/test/create.test.ts`.
- `local402-mcp` picks its network, Horizon, facilitator, FxPay contract and history file in
  `apps/mcp/src/network.ts`. Histories are kept apart by network. Tests: `apps/mcp/test/network.test.ts`.
- `local402-paywall` refuses when the wallet is on the other network, in either direction. It signs with the
  mainnet passphrase and routes XLM and EURC through the mainnet FxPay contract. A testnet route or an unknown FX
  contract is refused before anything is signed. Tests: `packages/paywall/test/paywall.test.ts`.
- Receipts label mainnet XLM and EURC by symbol and keep the network column, so testnet and mainnet rows never
  mix. Tests: `packages/server/test/receipts.test.ts`.

The mainnet demo is at [mainnet.local402.xyz](https://mainnet.local402.xyz/indicadores). Its receipts are at
[/receipts.csv](https://mainnet.local402.xyz/receipts.csv).

**Agent payments through `local402-mcp` within a CLP budget.** These come from
`npx tsx scripts/mainnet/mcp-budget.ts`. The limits are 100 CLP per payment and 160 CLP in total, and each
payment is 50 CLP to the demo route.

| # | When (UTC) | Result |
| --- | --- | --- |
| 1 | 2026-12-19 14:47:26 | [97cb6a5d…c09819fb](https://stellar.expert/explorer/public/tx/97cb6a5dc7e233b78d3c025cf8f4e772fa93d92c104dd8342041626fc09819fb) |
| 2 | 2026-12-19 14:47:36 | [41591937…523ade50](https://stellar.expert/explorer/public/tx/41591937abef4b52c58f70f35d02bcd2e70d1df3b45306ef7b460df8523ade50) |
| 3 | 2026-12-19 14:47:46 | [13576be3…273089da](https://stellar.expert/explorer/public/tx/13576be3ca75a13f2c4836360179a1b2f002e7de58d09183facbff11273089da) |
| 4 | 2026-12-19 | Refused before signing: "it would exceed the 160 CLP budget (0.1480629 of 0.1579335 USDC already spent)" |

**A route created with `create-local402 --mainnet`.** It sells `GET /hello` for 50 CLP. The seller already
existed, the facilitator had XLM and the buyer had USDC, so the command wrote the app and paid it once with USDC:

| When (UTC) | Transaction |
| --- | --- |
| 2026-12-19 14:49:01 | [8d39858f…0d37801c0](https://stellar.expert/explorer/public/tx/8d39858f71052986cc7af093850f10e2e9d4d6acbc5c6d6c06805d90d37801c0) |

**Varial payments through `local402-paywall` on mainnet.** One each in USDC, XLM and EURC, on
mainnet.local402.xyz. To be added.

**The mainnet receipts CSV against the chain.**

```text
$ npx tsx scripts/verify-receipts.ts https://mainnet.local402.xyz/receipts.csv
7 rows, 7 transactions, 0 mismatches
```
