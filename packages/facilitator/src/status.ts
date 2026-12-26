import { MAX_DISAGREEMENT_BPS, MAX_ORACLE_AGE_SECONDS, type OracleState } from "./oracle-guard.js";
import type { SpendLimits } from "./limits.js";
import type { Readiness } from "./ready.js";

const DAY_MS = 86_400_000;
/** How long a failed settlement or a tripped quota keeps its alert up, so a check that runs every 15 minutes sees it. */
export const ALERT_WINDOW_MS = 2 * 60 * 60 * 1000;

/** How one `/settle` request ended. `rejected` is a payment that was never valid: the payer's fault, not an alert. */
export type Outcome = "settled" | "failed" | "rejected" | "quota";

export interface Outcomes {
  settled: number;
  failed: number;
  rejected: number;
  quota: number;
  lastFailed?: { at: string; reason: string };
  lastQuota?: { at: string; reason: string };
}

type Redis = (...command: string[]) => Promise<unknown>;

/** What an unsuccessful settle response counts as: the schemes prefix with `invalid_` what they reject on verification. */
export function outcomeOf(errorReason: string | undefined): "failed" | "rejected" {
  return /^(settle_|unexpected_)/.test(errorReason ?? "unexpected_") ? "failed" : "rejected";
}

/**
 * Counts settle outcomes for the current UTC day: in Redis when configured, so every serverless instance adds to the
 * same count, and in this process's memory otherwise. Counting never fails a payment.
 */
export class OutcomeLog {
  private counts = new Map<string, string>();
  private countsDay = "";
  /** The last failure and the last tripped quota outlive the day, or one just before midnight UTC would go unseen. */
  private readonly last = new Map<string, string>();

  constructor(
    private readonly network: string,
    private readonly redis?: Redis,
    private readonly now: () => number = Date.now,
  ) {}

  async record(outcome: Outcome, reason = ""): Promise<void> {
    const { day, key, lastKey } = this.today();
    if (this.countsDay !== day) {
      this.countsDay = day;
      this.counts.clear();
    }
    this.counts.set(outcome, String(Number(this.counts.get(outcome) ?? 0) + 1));
    const last = outcome === "failed" ? "lastFailed" : outcome === "quota" ? "lastQuota" : undefined;
    const note = JSON.stringify({ at: new Date(this.now()).toISOString(), reason: reason.split("\n")[0].slice(0, 200) });
    if (last) this.last.set(last, note);
    if (!this.redis) return;
    try {
      await Promise.all([this.redis("HINCRBY", key, outcome, "1"), last && this.redis("HSET", lastKey, last, note)]);
      await this.redis("EXPIRE", key, String((7 * DAY_MS) / 1000));
    } catch {
      console.warn("status: could not save the settle outcome to Redis");
    }
  }

  /** `shared` says whether the counts cover every instance or only this one. */
  async read(): Promise<Outcomes & { shared: boolean }> {
    const { day, key, lastKey } = this.today();
    let fields = new Map([...(this.countsDay === day ? this.counts : []), ...this.last]);
    let shared = false;
    if (this.redis) {
      try {
        const flat = (await Promise.all([this.redis("HGETALL", key), this.redis("HGETALL", lastKey)])).flat() as string[];
        fields = new Map(Array.from({ length: flat.length / 2 }, (_, i) => [flat[2 * i], flat[2 * i + 1]]));
        shared = true;
      } catch {
        console.warn("status: could not read the settle outcomes from Redis, serving this instance's");
      }
    }
    const count = (name: Outcome) => Number(fields.get(name) ?? 0);
    const note = (name: string) => (fields.has(name) ? (JSON.parse(fields.get(name)!) as { at: string; reason: string }) : undefined);
    return { settled: count("settled"), failed: count("failed"), rejected: count("rejected"), quota: count("quota"), lastFailed: note("lastFailed"), lastQuota: note("lastQuota"), shared };
  }

  private today() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const prefix = `local402:outcomes:${this.network}`;
    return { day, key: `${prefix}:${day}`, lastKey: `${prefix}:last` };
  }
}

/** The fields this module reads of a Horizon operation, fetched with `join=transactions`. */
export interface HorizonOperation {
  id: string;
  paging_token: string;
  created_at: string;
  function?: string;
  transaction_hash: string;
  transaction_successful: boolean;
  asset_balance_changes?: { type: string; from?: string; to?: string; amount: string; asset_code?: string }[];
}

export interface LedgerActivity {
  /** Payments settled by the current fee payers, ever. */
  payments: number;
  /** Of those, payments whose seller is not one of the operator's own addresses. */
  paymentsToOthers: number;
  last?: { at: string; transaction: string; amount: string; asset: string };
  today: { payments: number; failed: number; busiestSeller: number };
  /** The last transaction that reached the ledger and failed there. */
  lastFailed?: { at: string; transaction: string };
  /** False when there was more history than was read, so the totals are a minimum. */
  complete: boolean;
}

/**
 * The seller's leg of a settlement. `exact` moves the token once, payer to seller. `exact-fx` also moves it through
 * FxPay and the pool, and may return change: the seller is whoever received a transfer, is not the payer, and sent none.
 */
export function sellerTransfer(operation: HorizonOperation) {
  const transfers = (operation.asset_balance_changes ?? []).filter((change) => change.type === "transfer");
  const senders = new Set(transfers.map((change) => change.from));
  return transfers.find((change) => change.to && !senders.has(change.to));
}

/** Summarises the fee payers' operations. Deploys, funding and other calls that pay nobody are not payments. */
export function summarize(operations: HorizonOperation[], own: string[], now: number, complete = true): LedgerActivity {
  const calls = [...new Map(operations.map((operation) => [operation.id, operation])).values()]
    .filter((operation) => operation.function === "HostFunctionTypeHostFunctionTypeInvokeContract")
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const payments = calls.flatMap((operation) => {
    const transfer = operation.transaction_successful ? sellerTransfer(operation) : undefined;
    return transfer ? [{ operation, transfer }] : [];
  });
  const failed = calls.filter((operation) => !operation.transaction_successful);
  const day = new Date(now).toISOString().slice(0, 10);
  const today = payments.filter(({ operation }) => operation.created_at.startsWith(day));
  const perSeller = new Map<string, number>();
  for (const { transfer } of today) perSeller.set(transfer.to!, (perSeller.get(transfer.to!) ?? 0) + 1);
  const [last] = payments;
  return {
    payments: payments.length,
    paymentsToOthers: payments.filter(({ transfer }) => !own.includes(transfer.to!)).length,
    last: last && { at: last.operation.created_at, transaction: last.operation.transaction_hash, amount: last.transfer.amount, asset: last.transfer.asset_code ?? "XLM" },
    today: { payments: today.length, failed: failed.filter((operation) => operation.created_at.startsWith(day)).length, busiestSeller: Math.max(0, ...perSeller.values()) },
    lastFailed: failed[0] && { at: failed[0].created_at, transaction: failed[0].transaction_hash },
    complete,
  };
}

const PAGE = 200;
const MAX_PAGES = 10;

/** Reads what the fee payers settled from Horizon: the ledger remembers it across instances, restarts and deploys. */
export async function ledgerActivity(horizonUrl: string, feePayers: string[], own: string[], now: number): Promise<LedgerActivity> {
  let complete = true;
  const histories = await Promise.all(
    feePayers.map(async (address) => {
      const operations: HorizonOperation[] = [];
      for (let page = 0, cursor = ""; ; page++) {
        const url = `${horizonUrl}/accounts/${address}/operations?limit=${PAGE}&order=desc&include_failed=true${cursor && `&cursor=${cursor}`}`;
        const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
        if (!response.ok) throw new Error(`Horizon answered ${response.status}`);
        const { _embedded } = (await response.json()) as { _embedded: { records: HorizonOperation[] } };
        operations.push(..._embedded.records);
        if (_embedded.records.length < PAGE) return operations;
        if (page + 1 === MAX_PAGES) {
          complete = false;
          return operations;
        }
        cursor = _embedded.records.at(-1)!.paging_token;
      }
    }),
  );
  return summarize(histories.flat(), own, now, complete);
}

export type AlertName = "oracle_stale" | "oracle_disagreement" | "fee_balance_low" | "settlement_failed" | "quota_tripped" | "not_ready";

export interface Alert {
  name: AlertName;
  message: string;
}

export interface Status {
  network: string;
  checkedAt: string;
  alerts: Alert[];
  exactFx: { paused: boolean; reason?: string };
  oracle: OracleState & { maxAgeSeconds: number; maxDisagreementBps: number };
  ready: Readiness;
  /** A fee payer under this many XLM raises `fee_balance_low`, before `/ready` fails at its own minimum. */
  feeAlertXlm: number;
  outcomes: Outcomes & { shared: boolean; errorRate: number };
  quota: { sellerPayments: { used: number; limit: number }; dailyFeesXlm: { used: number; limit: number } };
  /** Absent when Horizon did not answer. */
  ledger?: LedgerActivity;
}

export function buildStatus(input: {
  network: string;
  now: number;
  oracle: OracleState;
  settlementPaused: boolean;
  ready: Readiness;
  feeAlertXlm: number;
  outcomes: Outcomes & { shared: boolean };
  spend: SpendLimits;
  ledger?: LedgerActivity;
}): Status {
  const { oracle, ready, outcomes, ledger, spend, now, feeAlertXlm } = input;
  const xlm = (stroops: bigint) => Number(stroops) / 1e7;
  const recent = (at: string | undefined) => at !== undefined && now - Date.parse(at) < ALERT_WINDOW_MS;

  const alerts: Alert[] = [];
  if (oracle.paused === "exact_fx_paused_oracle_disagreement") {
    alerts.push({ name: "oracle_disagreement", message: `Reflector's two feeds are ${oracle.disagreementBps} bps apart on the euro (limit ${MAX_DISAGREEMENT_BPS}); exact-fx is paused` });
  } else if (oracle.paused) {
    const why = oracle.error ? `could not be read: ${oracle.error}` : `is ${oracle.ageSeconds}s old (limit ${MAX_ORACLE_AGE_SECONDS}s)`;
    alerts.push({ name: "oracle_stale", message: `Reflector's rate ${why}; exact-fx is paused` });
  }
  for (const payer of ready.feePayers) {
    // A payer whose balance could not be read is an RPC problem, reported below.
    if (payer.xlm !== undefined && Number(payer.xlm) < feeAlertXlm) {
      alerts.push({ name: "fee_balance_low", message: `fee payer ${payer.address} holds ${payer.xlm} XLM (alert under ${feeAlertXlm})` });
    }
  }
  if (recent(outcomes.lastFailed?.at)) {
    alerts.push({ name: "settlement_failed", message: `a settlement failed at ${outcomes.lastFailed!.at}: ${outcomes.lastFailed!.reason}` });
  } else if (recent(ledger?.lastFailed?.at)) {
    alerts.push({ name: "settlement_failed", message: `transaction ${ledger!.lastFailed!.transaction} failed on the ledger at ${ledger!.lastFailed!.at}` });
  }
  if (recent(outcomes.lastQuota?.at)) {
    alerts.push({ name: "quota_tripped", message: `a settlement was refused at ${outcomes.lastQuota!.at}: ${outcomes.lastQuota!.reason}` });
  }
  const broken = [ready.rpc.error, ready.fxContract.error, ...ready.feePayers.filter((payer) => payer.xlm === undefined).map((payer) => payer.error)].filter(Boolean);
  if (broken.length) alerts.push({ name: "not_ready", message: `the facilitator cannot settle: ${broken.join("; ")}` });

  const attempts = outcomes.settled + outcomes.failed;
  return {
    network: input.network,
    checkedAt: new Date(now).toISOString(),
    alerts,
    exactFx: input.settlementPaused ? { paused: true, reason: "settlement_paused" } : { paused: Boolean(oracle.paused), reason: oracle.paused },
    oracle: { ...oracle, maxAgeSeconds: MAX_ORACLE_AGE_SECONDS, maxDisagreementBps: MAX_DISAGREEMENT_BPS },
    ready,
    feeAlertXlm,
    outcomes: { ...outcomes, errorRate: attempts ? outcomes.failed / attempts : 0 },
    quota: {
      sellerPayments: { used: ledger?.today.busiestSeller ?? 0, limit: spend.sellerPayments },
      // Counted as the budget counts it: the most each settlement may cost, not what it did cost.
      dailyFeesXlm: { used: Number((xlm(spend.feePerSettlementStroops) * ((ledger?.today.payments ?? 0) + (ledger?.today.failed ?? 0))).toFixed(7)), limit: xlm(spend.dailyFeeStroops) },
    },
    ledger,
  };
}
