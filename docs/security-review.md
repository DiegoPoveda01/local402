# FxPay security review (internal)

This is an **internal** review of `contracts/fx-pay`, written by the authors. It is not an
external audit. Its purpose is to state the contract's invariants and trust boundaries plainly,
record what has been checked, and give an outside auditor a place to start. Where the README says
*"It is not audited,"* it still means it: nothing here replaces a paid third-party review.

Reviewed at `contracts/fx-pay/src/lib.rs` (161 lines), with 24 tests, all passing (`cargo test`). Updated on
2026-12-26. The scope, the deployed wasm and every finding so far are in the [audit package](audit-package.md).

## What the contract does

`pay(from, send_asset, max_send, dest_asset, dest_amount, pay_to, deadline)`:

1. Requires the payer's authorization for the exact call.
2. Rejects `max_send <= 0`, `dest_amount <= 0`, and `send_asset == dest_asset`.
3. Routes on Soroswap — the direct pool or a hop through the hub (XLM) — and picks the cheaper
   input, or fails with `NoRoute`.
4. Rejects if the required input exceeds `max_send` (`ExcessiveInput`).
5. Pulls `max_send` of `send_asset` from the payer into the contract.
6. Authorizes exactly one nested transfer of `amount_in` from the contract to the pool, and swaps
   for **exactly** `dest_amount` of `dest_asset`.
7. Transfers `dest_amount` to `pay_to`, refunds `max_send - amount_in` to the payer, emits `FxPaid`.

Everything after step 1 is one transaction. If any step fails, the whole thing reverts and nothing
moves.

## Invariants that hold, and why

- **The seller receives exactly `dest_amount` or the payment reverts.** The delivery on line 150 is
  an unconditional `transfer(this -> pay_to, dest_amount)`; if the swap did not leave that much in
  the contract, this transfer fails and the transaction reverts. The seller cannot be shorted.
- **The payer never spends more than `max_send`.** The input is bounded twice: `amount_in > max_send`
  reverts before any transfer (line 127), and the nested auth entry authorizes the pool to pull
  `amount_in`, not `max_send` (lines 137–147). The unused part is refunded (lines 151–153).
- **The contract holds no balance between payments.** Instance storage holds only `ROUTER` and `HUB`,
  both set once in the constructor. There is no setter, no admin, no upgrade, no pause. Any
  `send_asset` it touches is either swapped or refunded within the same call, as long as the router pulls the
  input it quoted ([known limit 1](audit-package.md#known-limits)); `dest_asset` is
  forwarded to the seller within the same call. The end-of-call balances are asserted to be zero in
  `delivers_exact_amount_and_refunds_unused_input`.
- **The payer's signature fixes the whole deal.** `from.require_auth()` binds every argument —
  `send_asset`, `max_send`, `dest_asset`, `dest_amount`, `pay_to`, `deadline`. A facilitator cannot
  redirect the funds, change the asset, or raise the amount after signing.
- **A missing or wrong route is a readable error, not a trap.** `route` uses `try_router_get_amounts_in`
  and treats an empty answer as "no route on this path," so one dead pool cannot hide a live hub route,
  and a total absence returns `NoRoute` the payer can read.

## Trust boundaries (what an auditor should push on)

- **The Soroswap router is trusted.** Its address is pinned at construction and never changes. The
  contract's guarantees hold *given* a router that behaves like Soroswap's: if a compromised router
  under-delivered `dest_asset`, the final transfer to the seller would revert (safe), but a router
  that manipulated `router_get_amounts_in` versus the actual swap price could push the input up to
  `max_send`. The payer is protected by `max_send`; the tightness of the quote is only as good as the
  pinned router. The mainnet address is the one Soroswap publishes, and its wasm hash matches (checked on
  2026-12-26).
- **`amount_in_max` on the swap is the freshly quoted `amount_in`, not `max_send`.** This is
  conservative (it reverts on any rounding above the quote inside the same transaction) rather than
  loose. Rounding cannot make the swap need one unit more than the quote: Soroswap's router works out both with
  the same `get_amounts_in`, on the same reserves, in the same transaction.
- **Token contracts are assumed standard (SEP-41).** `send_asset` and `dest_asset` are chosen by the
  payer and seller. A non-standard token with a transfer hook could re-enter, but no contract storage
  is mutated during `pay` after the reads, so there is no state for re-entry to corrupt.
- **The nested auth targets `router_pair_for(send_asset, path[1])`.** If the router misreported the
  pair, the authorized transfer context would not match what the swap pulls, and the swap would fail
  its own auth check and revert. Worth confirming against the production router's behavior.

## Test coverage

Ten tests, all passing: exact delivery + refund, quote-equals-spend, excessive input rejected, hub
routing when there is no direct pool, cheapest-route selection, no-route rejection, empty-amounts
router rejection, hub fallback when the direct pool answers empty, same-asset rejection, and payment
refused without payer authorization. The eleventh is a property test: 200 deterministic combinations of
direct and hub prices (including missing pools), destination amounts and `max_send` limits, asserting
on every one that the seller receives exactly `dest_amount`, the payer spends exactly the cheaper route,
FxPay ends with zero balance in both assets, and an invalid or insufficient `max_send` moves nothing.

Since December 2026 there are also property tests for four invariants, run against constant-product pools and
five kinds of router, and the same checks under `cargo fuzz`. Both run in CI on every push. They are described in the
[audit package](audit-package.md#invariants).

## Tooling results (2026-09-22)

- **`cargo clippy --all-targets`**: no correctness, suspicious or performance lints. Two style lints:
  `unnecessary_map_or` in `route` (suggests `is_none_or`) and `too_many_arguments` on `pay` (8/7), which
  is the call's ABI — every argument is one the payer's signature has to bind. Neither is fixed, on
  purpose: any edit to `lib.rs` changes the wasm, and the deployed contract is verified by its hash
  against a release built from this exact source.
- **`cargo audit`** (RustSec, 1 264 advisories, 215 crates): **no vulnerabilities**. One `unmaintained`
  warning, RUSTSEC-2024-0436 for `paste` 1.0.15, a proc-macro reached through `soroban-sdk` → the host's
  BLS12-381 code (`ark-ff`). It runs at compile time and is not part of the contract's logic.
  **On 2026-12-26** the same command reports newer advisories. None is in the deployed code's reach, and each one is
  answered in the [audit package](audit-package.md#every-finding-so-far).

## Limits by design (what a reviewer will raise, and why it stays)

- **Front-running up to `max_send`.** `amount_in` is priced from the pools at execution time, so someone
  who moves a pool just before the payment raises what the payer spends, up to `max_send` and never past
  it. The payer chooses that ceiling when signing: `Local402Client` refuses a `max_send` more than
  `maxFxPremiumBps` (5% by default) above the oracle value of the price, and the unused part is always
  refunded. The exposure is that premium, per payment, bounded by the payer's own signature.
- **No asset allowlist in the contract.** `send_asset` and `dest_asset` are whatever the payer signed.
  FxPay keeps no balance, so a hostile token can only affect the payment that chose it. The allowlist
  lives where the choice is made: the facilitator rejects a send asset it does not accept and any
  destination asset, amount or recipient that differs from the 402.
- **No pause.** A pause needs an admin key, and an admin key is a way to freeze or redirect payments.
  Since the contract holds nothing between calls, there is nothing a pause would protect; the off-switch
  is the facilitator, which can stop settling without touching the chain.
- **No TTL extension inside `pay`.** The instance and code entries are extended by
  `scripts/extend-ttl.sh` rather than by every payment, so an idle contract can be archived. Archival
  loses nothing — there are no balances — and a restore brings it back; it is a liveness chore, not a
  safety issue. A future version could extend the instance TTL in `pay` at the cost of a slightly higher
  fee per payment.

## Audit-readiness checklist

- [x] No admin, upgrade, or pause function
- [x] No persistent balances between payments
- [x] Payer authorization binds every argument
- [x] Input bounded by `max_send`; unused input refunded
- [x] Seller delivery is unconditional or the payment reverts
- [x] Unit tests against a mock router (happy path, refunds, routing, and every error)
- [ ] External third-party audit
- [x] Property test over routes, amounts and limits (200 cases); black-box fuzz of the deployed wasm with
      [kuyfi](https://github.com/alex0tico/kuyfi), 37 vectors, zero findings
- [x] Exact-out rounding: the quote and the swap use the same function in Soroswap's source, so they round alike
- [x] Property tests and fuzzing of the four invariants, in CI
- [x] Scout scan in CI, with every finding answered in the [audit package](audit-package.md#scout)
- [x] `cargo audit` on the dependency tree: advisories only in test and build dependencies, or in code FxPay does not call
- [x] `cargo clippy`: no correctness lints; two style lints left so the source keeps matching the deployed wasm
- [x] Pinned mainnet Soroswap router and hub addresses confirmed on the ledger (2026-12-26)

Until the external audit is done, the mainnet facilitator keeps its two guards: it
settles only for the demo seller and only for at least 0.01 USDC. The condition to lift them is in the
[Mainnet Readiness Plan](mainnet-readiness.md#gono-go).
