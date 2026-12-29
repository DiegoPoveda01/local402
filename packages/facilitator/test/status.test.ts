import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { x402Facilitator } from "@x402/core/facilitator";
import { FX_MAINNET, FX_TESTNET } from "@local402/fx";
import type { FiatRate, FiatRateSource } from "@local402/pricing";
import { createFacilitator, facilitatorConfig, OracleGuard, type LedgerActivity, type ReadinessProbe } from "../src/index.js";
import { ALERT_WINDOW_MS, OutcomeLog, outcomeOf, summarize, type HorizonOperation } from "../src/status.js";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const seller = Keypair.random().publicKey();
const secret = () => Keypair.random().secret();
const healthy: ReadinessProbe = { rpcHealthy: async () => true, balanceStroops: async () => 100_000_000n, contractExists: async () => true };
const quietLedger: LedgerActivity = { payments: 0, paymentsToOthers: 0, today: { payments: 0, failed: 0, busiestSeller: 0 }, complete: true };

/** A feed answering `prices` in USD with 14 decimals, `age` seconds old. */
function feed(prices: Record<string, number>, age = 60): FiatRateSource {
  return {
    async getRate(currency): Promise<FiatRate> {
      return { currency, usdPerUnit: BigInt(Math.round(prices[currency] * 1e6)) * 10n ** 8n, decimals: 14, timestamp: NOW / 1000 - age, source: "test" } as FiatRate;
    },
  };
}
const guard = (options: { eur?: number; eurc?: number; fiatAge?: number; exchangeAge?: number } = {}) =>
  new OracleGuard({ fiat: feed({ EUR: options.eur ?? 1.07 }, options.fiatAge), exchange: feed({ EURC: options.eurc ?? 1.07, XLM: 0.11 }, options.exchangeAge), now: () => NOW });

describe("the exact-fx pause", () => {
  it("settles while both feeds are fresh and agree within the client's overcharge bound", async () => {
    expect(await guard().state()).toEqual({ paused: undefined, ageSeconds: 60, disagreementBps: 0 });
    expect((await guard({ eur: 1, eurc: 1.02 }).state()).paused).toBeUndefined();
    expect((await guard({ fiatAge: 900 }).state()).paused).toBeUndefined();
  });

  it("pauses when either feed is past the age quotes are refused at, or dated as far in the future", async () => {
    expect(await guard({ fiatAge: 901 }).state()).toMatchObject({ paused: "exact_fx_paused_oracle_stale", ageSeconds: 901 });
    expect(await guard({ exchangeAge: 901 }).state()).toMatchObject({ paused: "exact_fx_paused_oracle_stale" });
    expect(await guard({ fiatAge: -901, exchangeAge: -901 }).state()).toMatchObject({ paused: "exact_fx_paused_oracle_stale" });
    // One feed in the future must not hide behind a fresh one.
    expect(await guard({ fiatAge: -901 }).state()).toMatchObject({ paused: "exact_fx_paused_oracle_stale" });
  });

  it("pauses when the feeds disagree by more than 200 bps, in either direction", async () => {
    for (const eurc of [1.0201, 0.9799]) expect((await guard({ eur: 1, eurc }).state()).paused, String(eurc)).toBe("exact_fx_paused_oracle_disagreement");
  });

  it("pauses when a feed cannot be read, and resumes by itself once it can", async () => {
    let now = NOW;
    let down = true;
    const fiat: FiatRateSource = { getRate: (currency) => (down ? Promise.reject(new Error("RPC timeout\nstack")) : feed({ EUR: 1.07 }).getRate(currency)) };
    const recovering = new OracleGuard({ fiat, exchange: feed({ EURC: 1.07, XLM: 0.11 }), now: () => now });
    expect(await recovering.state()).toEqual({ paused: "exact_fx_paused_oracle_unavailable", error: "RPC timeout" });
    down = false;
    now += 29_000;
    expect((await recovering.state()).paused).toBeDefined();
    now += 1_000;
    expect((await recovering.state()).paused).toBeUndefined();

    // The SDK rejects some reads with a plain object, and the alert has to say what it was.
    const plain = new OracleGuard({ fiat: { getRate: () => Promise.reject({ code: -32603, message: "internal error" }) }, exchange: feed({ EURC: 1.07, XLM: 0.11 }), now: () => now });
    expect((await plain.state()).error).toBe("internal error");
  });

  it("is on by default on mainnet and off on testnet", () => {
    const mainnet = { FACILITATOR_PRIVATE_KEY: secret(), NETWORK: "stellar:pubnet", FX_CONTRACT: FX_MAINNET.xlm, PAY_TO_ALLOWLIST: seller };
    expect(facilitatorConfig(mainnet)).toMatchObject({ fxOracleGuard: true, feeAlertXlm: 4, ownPayees: [] });
    expect(facilitatorConfig({ ...mainnet, FX_ORACLE_GUARD: "false", FEE_ALERT_XLM: "9", PAY_TO: seller })).toMatchObject({ fxOracleGuard: false, feeAlertXlm: 9, ownPayees: [seller] });
    expect(facilitatorConfig({ FACILITATOR_PRIVATE_KEY: secret() }).fxOracleGuard).toBe(false);
    expect(() => facilitatorConfig({ ...mainnet, FX_ORACLE_GUARD: "on" })).toThrow(/FX_ORACLE_GUARD must be true or false/);
    expect(() => facilitatorConfig({ ...mainnet, FEE_ALERT_XLM: "-1" })).toThrow(/FEE_ALERT_XLM/);
  });
});

describe("what the ledger says was paid", () => {
  const [payer, pool, fxPay, other] = Array.from({ length: 4 }, () => Keypair.random().publicKey());
  let id = 0;
  const operation = (at: string, moves: [string, string, string][], extra: Partial<HorizonOperation> = {}): HorizonOperation => ({
    id: String(++id),
    paging_token: String(id),
    created_at: at,
    function: "HostFunctionTypeHostFunctionTypeInvokeContract",
    transaction_hash: `tx${id}`,
    transaction_successful: true,
    asset_balance_changes: moves.map(([from, to, amount]) => ({ type: "transfer", from, to, amount, asset_code: "USDC" })),
    ...extra,
  });

  it("finds the seller in a plain payment and in a swap that returns change", () => {
    const plain = operation("2026-12-26T10:00:00Z", [[payer, seller, "0.05"]]);
    const swap = operation("2026-12-26T11:00:00Z", [[payer, fxPay, "1"], [fxPay, pool, "0.9"], [pool, other, "0.05"], [fxPay, payer, "0.1"]]);
    const old = operation("2026-12-25T11:00:00Z", [[payer, seller, "0.05"]]);
    expect(summarize([plain, swap, old, plain], [seller], NOW)).toEqual({
      payments: 3,
      paymentsToOthers: 1,
      last: { at: "2026-12-26T11:00:00Z", transaction: swap.transaction_hash, amount: "0.05", asset: "USDC" },
      today: { payments: 2, failed: 0, busiestSeller: 1 },
      lastFailed: undefined,
      complete: true,
    });
  });

  it("counts a failed transaction apart, and leaves out deploys and calls that pay nobody", () => {
    const failed = operation("2026-12-26T09:00:00Z", [], { transaction_successful: false });
    const deploy = operation("2026-12-26T09:00:00Z", [], { function: "HostFunctionTypeHostFunctionTypeCreateContractV2" });
    const ttl = operation("2026-12-26T09:00:00Z", []);
    expect(summarize([failed, deploy, ttl], [], NOW)).toMatchObject({ payments: 0, today: { payments: 0, failed: 1 }, lastFailed: { transaction: failed.transaction_hash } });
  });
});

describe("counting settle outcomes", () => {
  it("tells a settlement that failed from a payment that was never valid", () => {
    for (const reason of ["settle_exact_fx_submission_failed", "settle_exact_stellar_transaction_failed", "unexpected_settle_error", undefined]) expect(outcomeOf(reason), reason).toBe("failed");
    for (const reason of ["invalid_exact_stellar_payload_malformed", "invalid_exact_fx_x"]) expect(outcomeOf(reason), reason).toBe("rejected");
  });

  it("shares the counts through Redis, by network and day, and falls back to memory without failing", async () => {
    const hashes = new Map<string, Map<string, string>>();
    let up = true;
    const redis = async (command: string, key: string, field?: string, value?: string) => {
      if (!up) throw new Error("down");
      const hash = hashes.get(key) ?? new Map<string, string>();
      hashes.set(key, hash);
      if (command === "HINCRBY") hash.set(field!, String(Number(hash.get(field!) ?? 0) + Number(value)));
      if (command === "HSET") hash.set(field!, value!);
      return command === "HGETALL" ? [...hash].flat() : 1;
    };
    const [one, two] = [new OutcomeLog("stellar:pubnet", redis, () => NOW), new OutcomeLog("stellar:pubnet", redis, () => NOW)];
    await one.record("settled");
    await two.record("failed", "settle_x");
    expect(await one.read()).toEqual({ settled: 1, failed: 1, rejected: 0, quota: 0, lastFailed: { at: new Date(NOW).toISOString(), reason: "settle_x" }, lastQuota: undefined, shared: true });
    expect([...hashes.keys()].sort()).toEqual(["local402:outcomes:stellar:pubnet:2026-12-26", "local402:outcomes:stellar:pubnet:last"]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    up = false;
    await two.record("quota", "seller_payment_quota_exceeded");
    expect(await two.read()).toMatchObject({ settled: 0, failed: 1, quota: 1, shared: false });
  });
});

it("remembers a failure from just before midnight UTC, with the new day's counts at zero", async () => {
  let now = Date.parse("2026-12-26T23:59:00Z");
  const log = new OutcomeLog("stellar:pubnet", undefined, () => now);
  await log.record("failed", "settle_x");
  now += 120_000;
  expect(await log.read()).toMatchObject({ failed: 0, lastFailed: { at: "2026-12-26T23:59:00.000Z" } });
});

describe("GET /status and its alerts", () => {
  const servers: { close(): void }[] = [];
  afterEach(() => {
    servers.splice(0).forEach((server) => server.close());
    vi.restoreAllMocks();
  });

  async function start(options: { env?: Record<string, string>; oracleGuard?: OracleGuard; probe?: Partial<ReadinessProbe>; ledger?: () => Promise<LedgerActivity>; now?: () => number } = {}) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const facilitator = createFacilitator(facilitatorConfig({ FACILITATOR_PRIVATE_KEYS: secret(), ...options.env }), {
      probe: { ...healthy, ...options.probe },
      oracleGuard: options.oracleGuard ?? guard(),
      ledger: options.ledger ?? (async () => quietLedger),
      now: options.now ?? (() => NOW),
    });
    const server = facilitator.app.listen(0);
    servers.push(server);
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = async (path: string, scheme: string) => {
      const paymentRequirements = { scheme, network: "stellar:testnet", payTo: seller, asset: FX_TESTNET.xlm, amount: "100000" };
      const response = await fetch(`${url}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentPayload: { x402Version: 2 }, paymentRequirements }) });
      return (await response.json()) as { errorReason?: string; invalidReason?: string; success?: boolean };
    };
    const alerts = async () => (await facilitator.status()).alerts.map((alert) => alert.name);
    return { ...facilitator, url, post, alerts };
  }

  it("answers any origin, with no alerts when all is well", async () => {
    const { url } = await start();
    const response = await fetch(`${url}/status`, { headers: { origin: "https://local402.xyz" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(await response.json()).toMatchObject({ network: "stellar:testnet", alerts: [], exactFx: { paused: false }, ledger: { paymentsToOthers: 0 }, outcomes: { errorRate: 0 } });
  });

  it.each([
    ["oracle_stale", "exact_fx_paused_oracle_stale", { fiatAge: 901 }],
    ["oracle_disagreement", "exact_fx_paused_oracle_disagreement", { eur: 1, eurc: 1.03 }],
  ] as const)("%s: refuses exact-fx before the scheme runs and keeps settling exact", async (alert, reason, feeds) => {
    const settle = vi.spyOn(x402Facilitator.prototype, "settle").mockResolvedValue({ success: true, transaction: "ab", network: "stellar:testnet" });
    const { post, alerts, status } = await start({ oracleGuard: guard(feeds) });
    expect((await post("verify", "exact-fx")).invalidReason).toBe(reason);
    expect((await post("settle", "exact-fx")).errorReason).toBe(reason);
    expect(settle).not.toHaveBeenCalled();
    expect((await post("settle", "exact")).success).toBe(true);
    expect(await alerts()).toEqual([alert]);
    expect((await status()).exactFx).toEqual({ paused: true, reason });
  });

  it("fee_balance_low: fires under the threshold, while /ready still passes", async () => {
    const { alerts, ready } = await start({ probe: { balanceStroops: async () => 39_999_999n } });
    expect(await alerts()).toEqual(["fee_balance_low"]);
    expect((await ready()).ready).toBe(true);
    expect(await (await start({ probe: { balanceStroops: async () => 40_000_000n } })).alerts()).toEqual([]);
  });

  it("settlement_failed: fires on a failure and clears two hours later, but not for an invalid payment", async () => {
    let now = NOW;
    const settle = vi.spyOn(x402Facilitator.prototype, "settle").mockResolvedValue({ success: false, transaction: "ab", network: "stellar:testnet", errorReason: "invalid_exact_x" });
    const { post, alerts, status } = await start({ now: () => now, oracleGuard: guard() });
    await post("settle", "exact");
    expect(await alerts()).toEqual([]);
    settle.mockResolvedValue({ success: false, transaction: "ab", network: "stellar:testnet", errorReason: "settle_exact_stellar_transaction_failed" });
    await post("settle", "exact");
    expect(await alerts()).toEqual(["settlement_failed"]);
    expect((await status()).outcomes).toMatchObject({ failed: 1, rejected: 1, errorRate: 1 });
    now += ALERT_WINDOW_MS;
    expect(await alerts()).toEqual([]);
  });

  it("settlement_failed: a scheme nobody registered does not fire it, a transaction that failed on the ledger does", async () => {
    const { post, alerts } = await start();
    await post("settle", "upto");
    expect(await alerts()).toEqual([]);
    const lastFailed = { at: new Date(NOW - 60_000).toISOString(), transaction: "cd" };
    expect(await (await start({ ledger: async () => ({ ...quietLedger, lastFailed }) })).alerts()).toEqual(["settlement_failed"]);
  });

  it("quota_tripped: fires when a settlement is refused over a quota", async () => {
    vi.spyOn(x402Facilitator.prototype, "settle").mockResolvedValue({ success: true, transaction: "ab", network: "stellar:testnet" });
    const { post, alerts } = await start({ env: { SELLER_DAILY_PAYMENTS: "1" } });
    await post("settle", "exact");
    expect(await alerts()).toEqual([]);
    expect((await post("settle", "exact")).errorReason).toBe("seller_payment_quota_exceeded");
    expect(await alerts()).toEqual(["quota_tripped"]);
  });

  it("not_ready: fires when the RPC, an account read or FxPay fails, even if the SDK rejects with a plain object", async () => {
    expect(await (await start({ probe: { contractExists: async () => false } })).alerts()).toEqual(["not_ready"]);
    const { status } = await start({ probe: { balanceStroops: () => Promise.reject({ code: -32603, message: "internal error" }) } });
    expect((await status()).alerts).toEqual([{ name: "not_ready", message: "the facilitator cannot settle: internal error" }]);
  });

  it("still answers when Horizon does not", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { status } = await start({ ledger: () => Promise.reject(new Error("Horizon answered 503")) });
    expect(await status()).toMatchObject({ alerts: [], ledger: undefined });
  });
});
