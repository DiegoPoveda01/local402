# FxPay audit package

Where an external auditor of FxPay starts: what to look at, what it must hold, what has been checked and what was
found. It was written by the authors. **FxPay has not had an external audit**, and nothing here replaces one.

## Scope

| | |
| --- | --- |
| In scope | [`contracts/fx-pay/src/lib.rs`](../contracts/fx-pay/src/lib.rs), 161 lines of Rust. The whole contract |
| Entry points | `__constructor(router, hub)`, `pay(…)`, and the read-only `quote(…)`, `router()` and `hub()` |
| Worth reading with it | The facilitator's checks on an `exact-fx` payment, [`packages/fx/src/facilitator.ts`](../packages/fx/src/facilitator.ts), and the [scheme](scheme_exact_fx_stellar.md) |
| Out of scope | Soroswap, Stellar Asset Contracts, Reflector, and stock x402 `exact`, which never calls FxPay |

## What is deployed

| | |
| --- | --- |
| Mainnet contract | [`CA6Z4E55YN6LZEXBQPFCWUIMUJGAV42RLHYWWZ6SNIP4E73R2I2PUGHD`](https://stellar.expert/explorer/public/contract/CA6Z4E55YN6LZEXBQPFCWUIMUJGAV42RLHYWWZ6SNIP4E73R2I2PUGHD) |
| Wasm hash | `69a12d89059be04ac195f5acf40982d7e9ee93fd08f4df33626789d00ffccbd2` |
| Commit | `268f32c6f0b1b8cd437325b8c24469654dc9724e`, tag `v0.1.1` |
| Build | Release [`v0.1.1_contracts_fx-pay_cli27.0.0`](https://github.com/DiegoPoveda01/local402/releases/tag/v0.1.1_contracts_fx-pay_cli27.0.0), by GitHub Actions, with a SLSA provenance attestation that names that commit and this hash |
| `router()` | `CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH` |
| `hub()` | `CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA`, native XLM |

`lib.rs` has not changed since that tag: `git diff v0.1.1 -- contracts/fx-pay/src/lib.rs` prints nothing. To check
the hash and the two addresses on the ledger (checked on 2026-12-26):

```bash
NET=(--rpc-url https://mainnet.sorobanrpc.com --network-passphrase "Public Global Stellar Network ; September 2015")
FXPAY=CA6Z4E55YN6LZEXBQPFCWUIMUJGAV42RLHYWWZ6SNIP4E73R2I2PUGHD
stellar contract fetch "${NET[@]}" --id $FXPAY | sha256sum
stellar contract invoke "${NET[@]}" --id $FXPAY --source-account <any funded G... address> --send=no -- router
```

The router is the one Soroswap publishes in
[`mainnet.contracts.json`](https://github.com/soroswap/core/blob/main/public/mainnet.contracts.json), and the wasm on
the ledger at that address has the hash published there, `4c3db3eb…c4ba07`.

## Invariants

| # | Invariant | Where it is checked |
| --- | --- | --- |
| 1 | The seller receives exactly `dest_amount`, or nothing moves | `the_seller_receives_exactly_dest_amount` |
| 2 | The payer never spends more than `max_send` | `the_payer_never_spends_more_than_max_send` |
| 3 | The input the swap did not use goes back to the payer in the same call | `unused_input_always_goes_back`. It assumes that the router pulls what it quoted: see [Known limits](#known-limits) |
| 4 | `pay` changes no storage | `storage_does_not_change_during_pay` |

Each one is a property in [`props.rs`](../contracts/fx-pay/src/test/props.rs), run on 512 random cases on every push. The
same checks run under [`cargo fuzz`](../contracts/fuzz/fuzz_targets/pay.rs) for two minutes on every push. A case picks
the reserves of three constant-product pools with a 0.3% fee, the amounts, `max_send`, a payer without enough
balance, a passed deadline, and one of five routers: honest, one that takes more than it quoted, one that delivers
less, one that raises its price between the quote and the swap, and one that takes less than it quoted. A guard test
fails if fewer than 1 in 10 cases ends in a payment, so the properties cannot pass on refusals alone.

```bash
cd contracts && cargo test                                                  # unit and property tests
cd contracts/fuzz && cargo +nightly fuzz run pay -- -max_total_time=120     # Linux or macOS
```

## Threat model

[threat-model.md](threat-model.md): attackers and answers for the whole payment path, and [STRIDE](threat-model.md#stride)
for FxPay and the facilitator. The reasoning behind each invariant and the trust boundaries are in the
[internal review](security-review.md).

## Scout

[Scout](https://github.com/CoinFabrik/scout-audit) 0.3.19, CoinFabrik's static analyzer for Soroban, runs in CI on every
push, from an image pinned by digest. The [run of 2026-12-26](https://github.com/DiegoPoveda01/local402/actions/runs/51904801754) reported **1 critical,
4 medium and 1 enhancement**. We read each one against the code, and none can be exploited in the deployed contract.
The answers are ours and no third party has checked them. The job reports findings and does not fail on them, so a new
one has to be read in the job summary.

| Scout says | Where | Answer |
| --- | --- | --- |
| Critical: the subtraction could underflow | `lib.rs:152`, `max_send - amount_in` | It runs only inside `if max_send > amount_in`. The build also has `overflow-checks = true`, so an overflow would revert the payment and not wrap |
| Medium: `unwrap` on the router and on the hub | `lib.rs:91` and `lib.rs:96` | The constructor writes both at deployment, and nothing removes them |
| Medium: `unwrap` on the second asset of the path | `lib.rs:136` | `route` only builds paths of two or three assets |
| Medium: storage operation without access control | `lib.rs:64`, `push_back` | It is not storage. It is a vector in memory that holds two routes at most |
| Enhancement: `soroban-sdk` 27.0.6 is not the latest | `Cargo.toml` | True. It changes the wasm, so it is in the [remediation plan](#remediation-plan) |

## Known limits

None of these can short the seller or take more than the payer signed for.

1. **FxPay trusts the router to pull what it quoted.** It refunds `max_send - amount_in`, where `amount_in` is the
   router's quote and not what the router took. A router that delivered the asset and took less input would leave the
   difference in FxPay, with no way to get it out. Soroswap's router works its amounts out with the same function when
   it quotes and when it swaps, and takes exactly that. The router is pinned, so another one cannot be put in its
   place. `input_a_router_does_not_pull_stays_in_fxpay` writes this down. The fix is to refund the measured
   balance, and it needs a new wasm, so it goes in the version that gets audited.
2. **Tokens sent to FxPay outside a payment stay there.** There is no admin to return them.
3. **The payer can be front-run up to `max_send`.** That ceiling is signed, and the client keeps it within 5% of the
   oracle value by default.
4. **One venue.** Soroswap, directly or through XLM.
5. **No pause and no upgrade.** A bug is answered by the facilitator, which stops settling `exact-fx`, and by deploying
   a new contract that payers have to pin.
6. **`pay` does not extend the contract's own time to live.** Someone has to, before the date in the
   [readiness plan](mainnet-readiness.md#1-contract-status).

## Every finding so far

| Date | Source | Finding | Severity | Answer |
| --- | --- | --- | --- | --- |
| 2026-09 | Internal review | A router that answers with no amounts trapped the call, and hid a working hub route | Low | Fixed before `v0.1.1`: that path is skipped, or `NoRoute` is returned |
| 2026-09 | kuyfi, 37 black-box vectors on the same wasm | None | | |
| 2026-09-22 | `cargo clippy` | `unnecessary_map_or`, `too_many_arguments` | Style | Left: an edit to `lib.rs` changes the wasm, and the deployed hash would no longer match the source |
| 2026-09-22 | `cargo audit` | `paste` 1.0.15 is unmaintained (RUSTSEC-2024-0436) | Info | It is a compile-time macro of the SDK's host, and not in the contract |
| 2026-12-26 | `cargo audit` | Six vulnerability advisories published since October, in `crypto-bigint` 0.5.5 (RUSTSEC-2026-0387), `curve25519-dalek` 4.1.3 and 5.0.0 (0620) and `serde_json` 1.0.151 (0649, 0650, 0659) | Not in the wasm | They reach us through the SDK's test host and its build macros. `cargo tree -p fx-pay -e normal,no-proc-macro --target wasm32v1-none` lists none of them. They go away with the SDK upgrade planned for the audited version |
| 2026-12-26 | `cargo audit` | Nine unsoundness advisories in `heapless` 0.8.0 (RUSTSEC-2026-0574 to 0582) | Not reachable | It is in the contract's dependency tree through `stellar-strkey`, which the SDK uses to print an address in tests. FxPay never converts an address to text. Same upgrade |
| 2026-12-26 | `cargo audit` | `chrono` 0.4.45 is unmaintained (RUSTSEC-2026-0543), and four crates were yanked | Info | None is in the wasm |
| 2026-12-26 | Property tests | Input that the router does not pull stays in FxPay | Low | Known limit 1. Not reachable with the pinned router |
| 2026-12-26 | Internal review | Could Soroswap's exact-out rounding ask for one unit more than its quote and revert a good payment? | Info | No: `router_get_amounts_in` and `swap_tokens_for_exact_tokens` call the same `get_amounts_in` in the same transaction |
| 2026-12-26 | Internal review | The mainnet entries expire around 2027-01-18 | Operational | Open: a go/no-go item in the [readiness plan](mainnet-readiness.md) |
| 2026-12-26 | Scout 0.3.19 | 1 critical, 4 medium, 1 enhancement | As reported | None exploitable, by our reading. [One by one](#scout) |

## Remediation plan

The deployed wasm has no finding that calls for replacing it now. The version that goes to an external auditor will
change three things, together, because any of them changes the wasm and payers then have to pin a new contract:

1. Refund the measured balance, not the quoted one (known limit 1).
2. Move to a current `soroban-sdk`, which brings the dependency tree up to date.
3. Fix the two style lints.

## Questions we would ask an auditor

- Is there a way for the nested authorization to be used for anything but the first pool's transfer?
- Can a token with unusual behaviour (fee on transfer, clawback, a frozen account) make invariant 3 fail with the pinned router?
- Would you refund the measured balance, and does that open anything new?
