# Facilitator runbook

Operating a [`local402-facilitator`](facilitator.md) instance: its keys, how much XLM they need, how to
tell when they run low, and what to do when one leaks. The fees below are from Local402's own mainnet
settlements (see the README's cost table).

## Keys

Each instance has its own set of fee-paying accounts in `FACILITATOR_PRIVATE_KEYS`.

- **One set per instance, never shared.** `ChannelPool` keeps settlements in one process off each other's
  sequence numbers. It cannot see another process: two instances, or two replicas of one deployment, on
  the same account reject each other's transactions. Scaling out means a new set of keys per replica.
- **How many.** One key per settlement that can run at the same time. A settlement takes about 5 to 10
  seconds, so 2 keys handle a few per second; a third waits in a queue. More than 20 is rarely useful.
- **What each one does.** The first key pays the fee bump of every `exact` (plain USDC) settlement. Every
  key, picked in turn, is the source of `exact-fx` settlements and pays their fee. The first key therefore
  spends the most.
- **No trustlines needed.** The accounts only pay fees. They never receive the payments, which go from
  the payer to the seller.
- **Where they live.** In the host's secret store, never in the image or the repository.
  `local402-facilitator keys` writes them to `.env` with mode 600 and prints only public keys.

Making them:

```bash
npx local402-facilitator keys 3                         # testnet: created and funded by friendbot
NETWORK=stellar:pubnet npx local402-facilitator keys 3  # mainnet: created locally, you fund them
```

## Funding

On mainnet an account exists once it receives XLM: send each public key a payment from an exchange or
your treasury. Then `npx local402-facilitator check` shows every balance.

| | XLM |
| --- | --- |
| Base reserve, locked while the account exists | 1 |
| `MIN_FEE_BALANCE_XLM`, the floor where `/ready` turns 503 | 2 (default) |
| A plain USDC settlement (`exact`), paid by the first key | about 0.0024 |
| An `exact-fx` swap with FxPay's entries warm | about 0.0055 |
| The first `exact-fx` swaps after a fresh FxPay deployment | up to 0.081 |
| Ceiling the facilitator accepts for one `exact-fx` settlement | 0.1 resource fee plus at most 0.001 inclusion fee |

A practical start is 10 XLM per key, and more on the first key if most traffic is plain USDC: 7 XLM
above the floor is about 2,900 USDC settlements or 1,270 warm swaps. Fees rise under surge pricing,
since the facilitator bids twice the network's recent p99 inclusion fee, capped at 0.001 XLM.

On testnet friendbot gives each account 10,000 test XLM, which is enough for months.

## Monitoring and top-ups

Point the host's readiness check at `GET /ready`. It answers 503 when:

| Check | Error | Do |
| --- | --- | --- |
| RPC | the RPC's own error, or "RPC reports it is not healthy" | Wait, or switch `RPC_URL` to another provider. |
| A fee payer | "account does not exist: fund it with XLM" | Send it XLM. A new mainnet key does not exist until funded. |
| A fee payer | "below the N XLM minimum: top it up" | Send it XLM. The instance still settles until the account cannot pay, but the host stops routing to it. |
| FxPay | "FxPay contract not found: wrong FX_CONTRACT or its TTL expired" | Check `FX_CONTRACT`; on testnet, run `scripts/extend-ttl.sh`. |

Top up before `/ready` fails, not after: `/status` raises [`fee_balance_low`](#fee_balance_low) at twice
`MIN_FEE_BALANCE_XLM`, or at `FEE_ALERT_XLM`. A top-up is an ordinary XLM payment to the public key and needs no restart.

## Alerts

`GET /status` lists the alerts that are up. The mainnet instance's are shown on
[mainnet.local402.xyz/status](https://mainnet.local402.xyz/status). A GitHub Actions job,
[`monitor.yml`](../.github/workflows/monitor.yml), asks for them on a 15-minute schedule and fails if there is any;
GitHub emails the maintainer when a scheduled run fails. GitHub starts scheduled runs late or skips them: from
2026-12-26 to 2026-12-29 they were 3 to 11 hours apart. An alert from a single event stays up for two hours, so the job
can miss it. To check any instance by hand:

```bash
node scripts/alerts/check.ts https://your-facilitator.example   # exit code 1 if an alert is up
```

Every alert below can be fired on purpose on testnet with `npx tsx scripts/alerts/drill.ts`, or with the
[`alert-drill.yml`](../.github/workflows/alert-drill.yml) workflow.

To stop everything while you look into an alert, set `SETTLEMENT_PAUSED=true` and redeploy: `/verify` and `/settle`
then refuse with `settlement_paused`, and no fee is spent.

### `oracle_stale`

Reflector's rate is more than 900 seconds old, dated that far in the future, or cannot be read. Sellers already refuse
to quote at that age. `exact-fx` is paused; `exact` still settles quotes that were issued in time.

1. Nothing to restart: the pause lifts within 30 seconds of a good reading.
2. If the message is a read error, check the RPC first (`/ready`) and switch `RPC_URL` if it is down.
3. If the rate is old, check [Reflector](https://reflector.network) for an incident, and wait for it.
4. Do not set `FX_ORACLE_GUARD=false` to get payments moving. USDC payments do not need it.

### `oracle_disagreement`

Sellers price on Reflector's fiat feed. The payer's client values the XLM or EURC it sends on Reflector's exchange
feed. The euro is the one price both publish, as EUR and as EURC, and here they are more than 200 bps apart: the same
bound the client enforces with `maxOverchargeBps`. `exact-fx` is paused.

1. Compare both with an outside EUR/USD rate, to see which feed is off.
2. If the fiat feed is off, prices in every currency may be wrong, `exact` included: set `SETTLEMENT_PAUSED=true`.
3. If the exchange feed is off, or EURC itself lost its peg, leave it paused and wait. It resumes by itself.

### `fee_balance_low`

A fee payer holds less than `FEE_ALERT_XLM`. Settlements still work.

1. Send XLM to the address in the message. No restart is needed. See [Funding](#funding) for how much.
2. If it fell faster than your traffic explains, look at the account on stellar.expert. If you did not make those
   transactions, the key leaked: go to [Rotation](#rotation).

### `settlement_failed`

A payment passed verification and then did not settle, or a transaction failed on the ledger. The alert stays up for
two hours after the last failure. An invalid payment does not raise it.

1. Read the reason in the message. For `submission_failed`, the transaction never reached the ledger: check `/ready`,
   and switch `RPC_URL` if it repeats.
2. For `transaction_failed`, open the transaction on stellar.expert. A swap that needed more than the payer's
   `max_send` is the usual cause in `exact-fx`: the payer kept its funds and can pay again.
3. For `confirmation_pending`, look up the transaction before anyone pays again: it may have settled late.
4. If several fail in a row, set `SETTLEMENT_PAUSED=true`. Each failure on the ledger still costs its fee.

### `quota_tripped`

A settlement was refused with `seller_payment_quota_exceeded`, `seller_fee_quota_exceeded` or
`daily_fee_budget_exceeded`. No fee was spent. The alert stays up for two hours after the last refusal.

1. Look at who is paying whom on stellar.expert, from the fee payer's account.
2. If the traffic is real, raise the limit that tripped and redeploy. If not, leave it: it resets at 00:00 UTC.
3. The limits are enforced per process. On serverless hosting each instance counts its own, so the real ceiling is the
   limit times the instances running. The figures on `/status` come from the ledger and cover all of them.

### `not_ready`

`/ready` answers 503 because the RPC, an account read or FxPay failed. The message says which one. Follow the table in
[Monitoring and top-ups](#monitoring-and-top-ups).

### `service_down`

`/status` did not answer twice, 10 seconds apart. Only the check raises this one, since the service cannot.

1. Open `/health`. If it answers, the problem is `/status` or something it reads; payments still work.
2. If not, look at the host's logs and its status page. A deployment that will not start names the bad variable.
3. Roll back to the last deployment that worked.

## The FxPay TTL

Contract storage on Stellar expires unless someone extends it. When FxPay's instance or code expires,
`exact-fx` stops settling and `/ready` reports it. Anyone can pay for an extension:

```bash
SOURCE=<a funded stellar CLI identity> scripts/extend-ttl.sh   # testnet: FxPay, the SACs, Soroswap and its pairs
```

The script extends by 2,000,000 ledgers, about 115 days. Put it in the calendar well before then. Local402
extends its own testnet deployment; an instance pointing at its own FxPay owns that chore. The mainnet
contract's date and commands are in the [readiness plan](mainnet-readiness.md#1-contract-status).

## Rotation

Rotate a set of keys on a schedule, or at once if one may have leaked:

1. `NETWORK=... npx local402-facilitator keys 2 --out .env.next` and fund the new public keys.
2. Replace `FACILITATOR_PRIVATE_KEYS` on the host with the new set and redeploy. `SIGTERM` lets
   settlements in flight finish on the old keys.
3. Check `/ready` is 200 on the new keys, and that `/status` has no alerts. Its totals count the settlements of the
   current fee payers, so they start again from zero: write the old ones down first.
4. Move what is left on the old accounts back to your treasury with an account merge (the Stellar
   Laboratory, or the stellar CLI's `tx new account-merge`). Merging also removes the account, so a
   leaked key holds nothing.

A leaked fee-payer key exposes only that account's XLM: it cannot move payers' or sellers' funds, since
every payment needs the payer's own signature, and the facilitator rejects any transaction that would
move its own funds. Rotation is about the XLM on it and about stopping someone else from settling with
your sequence numbers.

## Mainnet allowlist

On `stellar:pubnet` the instance only settles for the sellers in `PAY_TO_ALLOWLIST` and refuses to start
without it. To add a seller:

1. Agree on the `FX_CONTRACT` both of you use: the payer's authorization is pinned to it.
2. Add the seller's `payTo` address to `PAY_TO_ALLOWLIST` and redeploy.
3. Ask them for one small payment and look up the transaction hash it returns on stellar.expert.

A seller that is not on the list gets `pay_to_not_allowed` from both `/verify` and `/settle`, before
anything is simulated or spent. `MIN_AMOUNT` keeps payments smaller than their own fee away; raise it
if the sellers you serve only charge more.

The minimum counts token units, so it only bounds anything for tokens that are worth something.
`ASSET_ALLOWLIST` defaults to USDC, XLM and EURC on `stellar:pubnet`; a payment in any other token gets
`asset_not_allowed`. If a seller you add is paid in another token, add its contract there too.
