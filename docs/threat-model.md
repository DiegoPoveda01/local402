# Threat model

Who can attack a Local402 payment, what they could get, and what stops them. It covers the whole path:
the seller's `402`, the payer's client, the facilitator, and the FxPay contract. The contract-level detail
behind the FxPay rows is in [security-review.md](security-review.md). Like that review, this was written by
the authors. **It is not an audit.**

## What is worth protecting

| Asset | Held by | Worst case if lost |
| --- | --- | --- |
| The payer's funds | The payer's account, and FxPay only for the length of one transaction | The payer spends more than the price, or pays for something else |
| The seller's revenue | The seller's account | The seller is paid less than its local price, or not at all |
| The facilitator's fee balance | The facilitator's fee-paying keys (XLM) | Someone else's traffic burns the fees, or a key leaks |
| The service itself | Seller API and facilitator | Payments stop: a stale price, a jammed facilitator |

FxPay holds nothing between payments. It has no admin, no upgrade and no pause, so there is no contract
balance to drain and no key that could redirect it.

## Attackers and mitigations

### A malicious or careless seller

| Attempt | Stopped by | Where |
| --- | --- | --- |
| Quote more than the local price is worth | `Local402Client` re-prices the route against its own oracle reading and refuses a quote more than 2% above it | `packages/client`, `maxOverchargeBps` |
| Quote on a stale or broken rate | The server refuses to quote when the rate is more than 15 minutes old, dated in the future, or zero, so no requirement is issued | `packages/pricing/src/quote.ts` |
| Change the price between the 402 and the paid retry | The quote is signed with `LOCAL402_QUOTE_SECRET`, and the facilitator checks amount, asset and recipient against the requirement | `packages/server`, `packages/fx` |

**Residual risk.** By default the seller and the payer read the same Reflector feed. That catches a seller
who misquotes, not a feed that is wrong. A payer that cares passes its own `oracle`. On mainnet the facilitator
also pauses `exact-fx` when Reflector's fiat rate is stale, or when its two feeds disagree on the euro by more
than 200 bps. That catches one feed drifting from the other, not both being wrong together.

### A malicious payer or agent

| Attempt | Stopped by | Where |
| --- | --- | --- |
| Pay a different amount, asset or recipient than the 402 asked for | `wrong_amount`, `wrong_asset` or `wrong_recipient` before simulation; FxPay reverts unless the seller receives exactly `dest_amount` | `packages/fx/src/facilitator.ts`, `contracts/fx-pay` |
| Smuggle extra authorizations into the transaction | Exactly one auth entry, rooted at FxPay's `pay`, with exactly one nested transfer (`unexpected_auth_entries`, `wrong_auth_root`, `wrong_auth_subinvocation`) | facilitator |
| Make the facilitator pay or sign as the payer | `facilitator_is_payer`, `unsafe_tx_or_op_source`, and `moves_facilitator_funds`, checked against the simulated events | facilitator |
| Pay with an asset nobody can route | `unsupported_send_asset` at the facilitator; `NoRoute` in FxPay otherwise | facilitator, contract |
| Hold a signed payment and replay it later | Signed deadline (`deadline_expired`, `deadline_too_far`), the auth's own expiry, and Stellar's nonce on the auth entry | facilitator, protocol |
| Make settlement expensive | Simulation must succeed, and the total fee must stay under `maxTransactionFeeStroops` (`fee_exceeds_maximum`) | facilitator |

### Someone draining the facilitator

Every settlement spends the facilitator's own XLM on fees. A public facilitator is therefore a target even
when nobody can steal payment funds through it.

| Attempt | Stopped by |
| --- | --- |
| Route dust payments through it to burn its fees | On mainnet, `MIN_AMOUNT` defaults to 100000 (0.01 USDC) |
| Use it to settle for arbitrary sellers | On mainnet, `PAY_TO_ALLOWLIST` defaults to the demo seller only (`pay_to_not_allowed`) |
| Flood `/verify` (an RPC simulation each) or `/settle` | 60 verify and 20 settle requests per minute per client IP; `trust proxy` is set to one hop so a client cannot pick its own IP through `X-Forwarded-For` |
| Send oversized or malformed bodies | 64 KB body limit; shape checks before the scheme runs (`invalid_request_body`, `invalid_payment_requirements`) |
| Spend the fees through one allowlisted seller, within the rate limits | A per-seller daily quota: on mainnet 100 settlements (`SELLER_DAILY_PAYMENTS`) and 10 XLM of fees (`SELLER_DAILY_FEE_XLM`) per UTC day (`seller_payment_quota_exceeded`, `seller_fee_quota_exceeded`) |
| Spend the fees through many sellers at once | A global daily fee budget, 50 XLM on mainnet (`DAILY_FEE_BUDGET_XLM`, `daily_fee_budget_exceeded`) |
| Anything the limits above did not foresee | A kill switch: `SETTLEMENT_PAUSED=true` refuses every verify and settle (`settlement_paused`) with one environment change and a restart |

The quotas and the budget are checked after every other refusal and before the scheme runs, so a refused
request spends no fee and no RPC call. A settle response does not say what it cost, so each settlement counts
as `FEE_PER_SETTLEMENT_XLM` (0.1 XLM, the most an `exact-fx` settlement may cost): a budget can be reached
early, never exceeded. A settlement that never reached the ledger gives its share back.

**Residual risk.** The rate limits, the quotas and the budget live in memory, so on a serverless deployment
each instance counts on its own and the real ceiling is the budget times the number of instances. They reset
when an instance restarts. The fee keys' balances stay the hard ceiling: fund them with operating float only.
The allowlist and the minimum stay on until FxPay has an external audit.

### Someone who steals a facilitator key

The keys pay fees. They cannot spend a payer's funds: the payer's authorization fixes the asset, amount,
recipient and deadline, and the facilitator only wraps it. A stolen key loses whatever XLM that key holds
for fees. Mitigations: fund fee keys with operating float only; give each instance its own keys
(`FACILITATOR_PRIVATE_KEYS`), so one leak is one instance; rotate by replacing the variable.

### A seller that settles through another facilitator (exact-only mode)

With `localRoute(price, { exactOnly: true })` and `local402Server(url, network, { apiKey, exactOnly: true })`
a seller prices in local currency and settles stock `exact` USDC through any x402 facilitator for Stellar, such
as OpenZeppelin's public one. Local402's facilitator, its allowlist and its limits are not involved, so no one
adds the seller by hand, and no Local402 fee is at stake.

| Attempt | Stopped by |
| --- | --- |
| Leak the facilitator's API key through logs | `local402Server` never repeats the key or the facilitator URL in an error, and sends the key only as `Authorization: Bearer` to that facilitator |
| Pay a route an `exact-fx` option the facilitator cannot settle | An exact-only route advertises only `exact`, and the server registers only `exact` |
| Misquote the local price | Unchanged: the quote is signed and `Local402Client` re-prices it against its own oracle |

**Residual risk.** The seller trusts that facilitator with verification and settlement, and that
facilitator's own limits and terms apply to its API key. A leaked key spends the seller's quota there, not
the seller's funds: settlement still needs the payer's signature.

### Someone on the network: front-running and pool manipulation

| Attempt | Bounded by |
| --- | --- |
| Move a Soroswap pool just before the payment so the swap costs more | The payer signs a `max_send`. FxPay reverts with `ExcessiveInput` above it, and refunds whatever is unused below it. The client refuses a `max_send` more than 5% above the oracle value (`maxFxPremiumBps`) |
| Make the swap deliver less than the price | Impossible without reverting: the seller is paid with an unconditional `transfer(dest_amount)` after the swap |

**Residual risk.** Per payment, an attacker can push the payer's cost up to the premium the payer accepted,
and no further. It is a bounded loss the payer chose when signing, not an open one.

### A compromised dependency

| Dependency | Trust placed in it | If it misbehaves |
| --- | --- | --- |
| Reflector oracle | Prices the local currency | A wrong feed gives a wrong price. Age and zero checks catch a dead feed, not a wrong one; an independent payer oracle catches a disagreeing one, and the facilitator pauses `exact-fx` when the fiat and exchange feeds disagree on the euro |
| Soroswap router (pinned in FxPay's constructor) | Quotes and executes the swap | It cannot short the seller (the final transfer reverts). It could push the payer's input up to `max_send`, or leave part of it in FxPay (see [the audit package](audit-package.md#known-limits)) |
| SEP-41 token contracts | Standard transfers | FxPay mutates no storage during `pay`, so re-entry has no state to corrupt |
| x402 SDK | Builds and settles `exact` | Pinned to an exact version (2.25.0); the one upstream bug we hit was fixed in [x402#3503](https://github.com/x402-foundation/x402/pull/3503) |

## STRIDE

The same system, read by the six STRIDE categories, so that a gap in the attacker list above has a second chance to
show. "Test" is where the answer is checked. Residual risks are the ones we accept, and why.

### FxPay

| | Threat | Answer | Test | Residual |
| --- | --- | --- | --- | --- |
| **S**poofing | Someone pays from an account that is not theirs | `from.require_auth()` binds every argument of `pay` | `requires_payer_authorization` | None in the contract. The payer's key is the payer's |
| **S**poofing | A fake FxPay asks for the signature | The payer's client pins the FxPay address and refuses another (`fxContract`) | `packages/fx`, `packages/paywall/test/paywall.test.ts` | A payer that pins a wrong address |
| **T**ampering | The router delivers less, or takes more than it quoted | The delivery is an unconditional transfer, and the nested authorization is for exactly the quoted input | `a_router_that_delivers_short_reverts_the_payment`, `a_router_cannot_take_more_than_the_quoted_input`, the four properties, fuzzing | A router that quotes high can spend up to `max_send` |
| **T**ampering | The code or the pinned router is replaced | No upgrade function, no setter and no admin. `ROUTER` and `HUB` are written once, by the constructor | `storage_does_not_change_during_pay` | None |
| **R**epudiation | A payer or a seller denies a payment | The transaction carries the payer's signature, and FxPay emits `FxPaid` with both parties and both amounts | `emits_the_delivery_and_the_refund_the_facilitator_checks` | None |
| **I**nformation disclosure | Payments are public | They are, by design: it is a public ledger, and FxPay stores no personal data | n/a | Amounts and accounts can be linked by anyone |
| **D**enial of service | The contract's entries expire | Anyone can pay to extend them, and an archived contract can be restored. It holds no balance to lose | `/ready` reports a missing contract | A payment fails until someone restores it. The date is in the [readiness plan](mainnet-readiness.md) |
| **D**enial of service | A pool is empty, missing or moved | `NoRoute` or `ExcessiveInput`, and nothing moves | `rejects_when_no_route_exists`, `rejects_when_swap_needs_more_than_max_send` | No other venue is tried |
| **E**levation of privilege | Someone uses FxPay's own authority to move tokens | It authorizes one transfer, for one amount, to one pool, inside the payer's own call | `a_router_cannot_take_more_than_the_quoted_input` | Tokens sent to FxPay outside a payment stay there |

### Facilitator

| | Threat | Answer | Test | Residual |
| --- | --- | --- | --- | --- |
| **S**poofing | A client hides its IP to pass the rate limit | `trust proxy` is one hop | `packages/facilitator/test` | Many real IPs. The quotas and the fee budget still hold |
| **S**poofing | A payment pretends to come from the facilitator | `facilitator_is_payer`, `unsafe_tx_or_op_source`, `moves_facilitator_funds` | `packages/fx/test` | None known |
| **T**ampering | The payload differs from the 402 | Amount, asset, recipient and deadline are checked before simulation, and the events after it | `packages/fx/test` | None known |
| **R**epudiation | A seller says a payment never settled, or the reverse | Every settlement answers with its transaction hash, and receipts are checked against the ledger | `scripts/verify-receipts.ts` | None |
| **I**nformation disclosure | A key or an API key leaks through an error, a log or `/status` | `/status` shows public keys, balances and counts. Errors never repeat a key or a facilitator URL | `packages/facilitator/test`, `packages/server/test` | The host's own secret store |
| **D**enial of service | The fee balance is drained, or requests flood it | Rate limits, seller quotas, a daily fee budget, `MIN_AMOUNT`, a kill switch and alerts | `packages/facilitator/test`, the [alert drill](../.github/workflows/alert-drill.yml) | Limits count per instance, so the balance is the hard ceiling |
| **D**enial of service | The oracle is stale or wrong | `exact-fx` pauses and `/status` says so. `exact` keeps settling | the alert drill | Sellers cannot quote while the feed is down |
| **E**levation of privilege | A seller off the list gets `exact-fx` settled on mainnet | `PAY_TO_ALLOWLIST` is required there, and `/verify` and `/settle` both check it | `packages/facilitator/test` | Whoever controls the host's variables controls the list |

## Out of scope

- **Key management on the payer's side.** The wallet or agent holding the payer's secret is the payer's.
- **Seller-side accounting.** Turning USDC into local currency after the sale is not Local402's job.
- **Availability of Stellar, Soroban RPC or Reflector.**

## What would change this model

- **An external audit of FxPay.** It has not happened and it is not funded. What an auditor starts from is in the
  [audit package](audit-package.md). Until there is a report, the mainnet facilitator keeps its allowlist and its
  minimum amount.
- **A seller other than the demo on mainnet.** It needs no change here: in exact-only mode it settles through
  another facilitator and never touches Local402's fees. Settling `exact-fx` through Local402's facilitator is
  an allowlist entry, such as kuyfi ([kuyfi#2](https://github.com/alex0tico/kuyfi/issues/2)), not a code
  change. Each entry widens who can spend the facilitator's fees, so each one is added by hand, and the
  per-seller quota bounds what each one can spend in a day.
