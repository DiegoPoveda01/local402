# Mainnet Readiness Plan

Where Local402 stands on mainnet on 2026-12-26, in the four parts the Stellar Chile chapter asks for, with a go/no-go
list at the end. Every number was measured, and each one says where it comes from.

**In short.** `exact` is open: any seller can price in local currency and settle on mainnet through a facilitator of
their choice. `exact-fx` is not. It settles only for our demo seller until FxPay has an external audit with no open
high-severity finding. There is no date for that, because the audit is not funded.

## 1. Contract status

| | |
| --- | --- |
| FxPay on mainnet | [`CA6Z4E55…2I2PUGHD`](https://stellar.expert/explorer/public/contract/CA6Z4E55YN6LZEXBQPFCWUIMUJGAV42RLHYWWZ6SNIP4E73R2I2PUGHD) |
| Wasm hash | `69a12d89059be04ac195f5acf40982d7e9ee93fd08f4df33626789d00ffccbd2`, from commit `268f32c` (tag `v0.1.1`), built by GitHub Actions with a provenance attestation |
| Admin, upgrade, pause | None. A fix is a new contract, and payers have to pin it |
| Balance held | 0 XLM, 0 USDC, 0 EURC (read on 2026-12-26) |
| Router and hub | Soroswap's published mainnet router, and native XLM. Read from the contract and checked on 2026-12-26 |
| Time to live | **The instance lives until ledger 66,601,086 and the code until 66,601,082: about 2027-01-18** |

The time to live is the one item here with a deadline. If nobody extends it, `exact-fx` stops, `/ready` and the status
page say so, and restoring the contract brings it back. No funds are at risk, and `exact` does not use FxPay. The status
page does not warn ahead of time, so the date is written here. Anyone can pay for the extension. Simulated on 2026-12-26,
one million more ledgers (about 58 days) for both entries costs 2.4 XLM, and two million costs 6.5 XLM:

```bash
NET=(--rpc-url https://mainnet.sorobanrpc.com --network-passphrase "Public Global Stellar Network ; September 2015")
stellar contract extend "${NET[@]}" --source-account <key with XLM> --ledgers-to-extend 1000000 \
  --id CA6Z4E55YN6LZEXBQPFCWUIMUJGAV42RLHYWWZ6SNIP4E73R2I2PUGHD
stellar contract extend "${NET[@]}" --source-account <key with XLM> --ledgers-to-extend 1000000 \
  --wasm-hash 69a12d89059be04ac195f5acf40982d7e9ee93fd08f4df33626789d00ffccbd2
```

## 2. Audit and security

- **External audit: not done, and not funded.** The [audit package](audit-package.md) is what an auditor starts from.
- **Invariants.** Four, each with a property test (512 random cases) and a two-minute fuzz run in CI on every push. The
  run of 2026-12-26 did 9,852 executions with no crash.
- **Static analysis.** Scout runs in CI on every push. On 2026-12-26 it reported 1 critical, 4 medium and 1 enhancement. We
  found none exploitable, and [each one is answered](audit-package.md#scout). `cargo audit` reports advisories in the
  SDK's dependencies, [answered too](audit-package.md#every-finding-so-far).
- **Threat model.** [Attackers and STRIDE](threat-model.md#stride) for FxPay and the facilitator.
- **Known limits.** [Listed in the audit package](audit-package.md#known-limits). None can short the seller or take more
  than the payer signed for.
- **Keys.** The fee key holds a few XLM and can do nothing but pay fees. Rotation is in the
  [runbook](facilitator-runbook.md#rotation).

## 3. Testnet and mainnet results

| | Testnet | Mainnet |
| --- | --- | --- |
| Payments settled by our facilitator | 107 receipts in the November CSV, 0 mismatches ([evidence](november-sprint.md)) | 19: 8 `exact` and 11 `exact-fx`, of which 4 on the current FxPay |
| Failed transactions | | 0 of 29 sent by the fee account |
| Payments through a facilitator that is not ours | | 1, through [OpenZeppelin's](december-sprint.md) |
| Exact delivery | Every push, against mock routers | 4 of 4 on the current FxPay: the seller got the exact amount, and the input equals the swap plus the refund, to the last unit |
| Network fee per payment | | `exact` 0.0012 to 0.0024 XLM. `exact-fx` 0.0041 to 0.0055 XLM, and up to 0.081 XLM for the first ones after a deploy |
| Receipts against the chain | 0 mismatches | 10 rows, 10 transactions, 0 mismatches |
| Scheduled checks since 2026-12-14 | `create-local402` from npm to a paid route: 27 of 28 | Smoke test, every 6 hours: 28 of 28 |
| **Payments to payees that are not ours, on our facilitator** | | **0** |

The payments and fees were read from Horizon for the facilitator's account,
`GCGJ2YWI3GOQMZ2JKTJVLSHPBALRERRS7SOLTX5VLHRDQBLYEPPYXQLD`. The one `create-local402` run that failed, on 2026-12-22,
was refused before it settled because the network fee was over the facilitator's maximum
(`invalid_exact_stellar_payload_fee_exceeds_maximum`), and the next run passed. Every mainnet payment so far was paid by the
builder.

## 4. Launch, monitoring and support

**Launch.** It has three stages, and only the first is open.

1. **Now.** Any seller, `exact`, through any x402 facilitator on Stellar, with the price in local currency.
2. **After the audit.** `exact-fx` for sellers off the allowlist, under the same quotas: 100 payments and 10 XLM of fees a
   day per seller, 50 XLM a day in total.
3. **After that.** The quotas are revisited with real use, not before.

**Monitoring.** The [status page](https://mainnet.local402.xyz/status) shows the oracle's age, the last settlement, the
fee balance, the error rate and the quotas. A [workflow](../.github/workflows/monitor.yml) reads it on a 15-minute
schedule, and a failed run emails the builder. GitHub really ran it every 3 to 11 hours from 2026-12-26 to 2026-12-29, so
an alert that lasts two hours can be missed. There are seven alerts, and all of them have fired on purpose in a
[logged run](https://github.com/DiegoPoveda01/local402/actions/runs/51902434300). `exact-fx` pauses by itself when the oracle is
stale or its feeds disagree.

**Support.** One person, best effort, with no on-call and no uptime promise. Bugs go to
[GitHub issues](https://github.com/DiegoPoveda01/local402/issues). Each alert has a [runbook](facilitator-runbook.md#alerts)
entry, and the kill switch stops every settlement with one variable.

## Go/no-go

To keep the mainnet service running as it is today. Measured on 2026-12-26:

| Condition | Must hold | Measured | |
| --- | --- | --- | --- |
| A seller we did not add can settle | At least 1 payment | 1, through OpenZeppelin's facilitator (D1) | Go |
| Limits refuse before a fee is spent | A test for each limit | All pass (D1) | Go |
| Mainnet receipts match the chain | 0 mismatches | 0 of 10 (D2) | Go |
| An agent stays inside its budget | Refused before signing | 3 paid, the 4th refused (D2) | Go |
| Failed mainnet transactions | 0 | 0 of 29 | Go |
| Every alert has fired | 7 of 7 | 7 of 7 (D3) | Go |
| Oracle age | Under 900 s | 49 s (D3) | Go |
| Oracle feeds agree on the euro | Within 200 bps | 4 bps (D3) | Go |
| Fee balance | Over 4 XLM | 4.21 XLM (D3) | Go, and close to the alert: top it up |
| FxPay's entries are alive | More than 30 days left | About 23 days | **No-go until it is extended** |

To open `exact-fx` beyond the allowlist, there is one condition:

| Condition | Must hold | Today | |
| --- | --- | --- | --- |
| External audit of FxPay | A report with no open high-severity finding | No audit, and no funding for one | **No-go** |

Until that report exists, `exact-fx` stays on the allowlist, under the quotas. It never opens on a date.
