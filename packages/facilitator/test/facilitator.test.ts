import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { FX_MAINNET, FX_TESTNET } from "@local402/fx";
import { createFacilitator, describe as startupLine, facilitatorConfig, newKeys, RateLimiter, refusal, SpendGuard, writeKeys, type ReadinessProbe } from "../src/index.js";

/** The deployable facilitator: its environment, its limits and refusals, and what /health and /ready report. */

const code = (code: string) => expect.objectContaining({ code });
const secret = () => Keypair.random().secret();
const seller = Keypair.random().publicKey();
const FX_MAINNET_TEST = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

describe("facilitatorConfig", () => {
  it("runs on testnet with only a key, and says what it defaulted", () => {
    const config = facilitatorConfig({ FACILITATOR_PRIVATE_KEY: secret() });
    expect(config).toMatchObject({
      network: "stellar:testnet",
      fxContract: FX_TESTNET.fxContract,
      sendAssets: [FX_TESTNET.xlm, FX_TESTNET.eurc],
      port: 4022,
      payToAllowlist: [],
      assetAllowlist: [],
      minAmount: 0n,
      limits: { verify: 60, settle: 20 },
      // Clients connect straight to it unless the operator says a proxy is there: trusting one that is not
      // lets every caller write its own X-Forwarded-For and get a fresh rate-limit bucket per request.
      trustProxy: 0,
    });
  });

  it("names the variable and what it accepts", () => {
    const key = secret();
    expect(() => facilitatorConfig({})).toThrow(code("INVALID_CONFIG"));
    expect(() => facilitatorConfig({})).toThrow(/FACILITATOR_PRIVATE_KEYS is required/);
    expect(() => facilitatorConfig({ FACILITATOR_PRIVATE_KEYS: seller })).toThrow(/entry 1 is a public key/);
    expect(() => facilitatorConfig({ FACILITATOR_PRIVATE_KEYS: `${key},${key}` })).toThrow(/repeats a key/);
    expect(() => facilitatorConfig({ FACILITATOR_PRIVATE_KEY: key, NETWORK: "stellar:mainnet" })).toThrow(/NETWORK must be/);
    expect(() => facilitatorConfig({ FACILITATOR_PRIVATE_KEY: key, MIN_AMOUNT: "0.01" })).toThrow(/MIN_AMOUNT must be a whole number/);
    expect(() => facilitatorConfig({ FACILITATOR_PRIVATE_KEY: key, SETTLE_RATE_LIMIT: "0" })).toThrow(/SETTLE_RATE_LIMIT must be a whole number at least 1/);
    expect(() => facilitatorConfig({ FACILITATOR_PRIVATE_KEY: key, PORT: "70000" })).toThrow(/PORT must be a whole number from 1 to 65535/);
    expect(() => facilitatorConfig({ FACILITATOR_PRIVATE_KEY: key, SEND_ASSETS: "XLM" })).toThrow(/SEND_ASSETS/);
    expect(() => facilitatorConfig({ FACILITATOR_PRIVATE_KEY: key, PAY_TO_ALLOWLIST: "kuyfi" })).toThrow(/PAY_TO_ALLOWLIST must list seller addresses/);
    expect(() => facilitatorConfig({ FACILITATOR_PRIVATE_KEY: key, ASSET_ALLOWLIST: "USDC" })).toThrow(/ASSET_ALLOWLIST must list token contract addresses/);
  });

  it("never repeats a secret key or an RPC URL in its messages", () => {
    const key = secret();
    const run = (env: Record<string, string>) => {
      try {
        facilitatorConfig({ FACILITATOR_PRIVATE_KEY: secret(), ...env });
      } catch (error) {
        return String(error);
      }
      return "";
    };
    expect(run({ PAY_TO_ALLOWLIST: key })).toMatch(/a secret key \(not shown\)/);
    expect(run({ PAY_TO_ALLOWLIST: key })).not.toContain(key);
    expect(run({ FX_CONTRACT: key })).not.toContain(key);
    expect(run({ RPC_URL: "ftp://rpc.example/key-123" })).not.toContain("key-123");
  });

  it("only settles for named sellers on mainnet, and above a minimum", () => {
    const mainnet = { FACILITATOR_PRIVATE_KEY: secret(), NETWORK: "stellar:pubnet", FX_CONTRACT: FX_MAINNET_TEST };
    expect(() => facilitatorConfig({ ...mainnet, FX_CONTRACT: "" })).toThrow(/FX_CONTRACT .* is required on stellar:pubnet/);
    expect(() => facilitatorConfig(mainnet)).toThrow(/PAY_TO_ALLOWLIST is required on stellar:pubnet/);
    // An empty allowlist, as .env.example ships it, is unset: it never means "any seller".
    expect(() => facilitatorConfig({ ...mainnet, PAY_TO_ALLOWLIST: "" })).toThrow(/PAY_TO_ALLOWLIST is required/);
    expect(facilitatorConfig({ ...mainnet, PAY_TO: seller })).toMatchObject({ payToAllowlist: [seller], minAmount: 100000n });
    // The minimum counts token units, so on mainnet it only means something for tokens with a price.
    expect(facilitatorConfig({ ...mainnet, PAY_TO: seller }).assetAllowlist).toEqual([FX_MAINNET.usdc.contract, FX_MAINNET.xlm, FX_MAINNET.eurc.contract]);
    expect(facilitatorConfig({ ...mainnet, PAY_TO: seller, ASSET_ALLOWLIST: FX_MAINNET.usdc.contract }).assetAllowlist).toEqual([FX_MAINNET.usdc.contract]);
    expect(facilitatorConfig({ ...mainnet, PAY_TO_ALLOWLIST: ` ${seller} `, MIN_AMOUNT: "500000" })).toMatchObject({
      payToAllowlist: [seller],
      minAmount: 500000n,
    });
  });
});

describe("spending limits", () => {
  const limits = { paused: false, sellerPayments: 0, sellerFeeStroops: 0n, dailyFeeStroops: 0n, feePerSettlementStroops: 1_000_000n };
  const other = Keypair.random().publicKey();

  it("reads the kill switch, quotas and budget from the environment, bounded by default on mainnet", () => {
    const mainnet = { FACILITATOR_PRIVATE_KEY: secret(), NETWORK: "stellar:pubnet", FX_CONTRACT: FX_MAINNET_TEST, PAY_TO: seller };
    expect(facilitatorConfig({ FACILITATOR_PRIVATE_KEY: secret() }).spend).toEqual({ ...limits, paused: false });
    expect(facilitatorConfig(mainnet).spend).toEqual({
      paused: false,
      sellerPayments: 100,
      sellerFeeStroops: 100_000_000n,
      dailyFeeStroops: 500_000_000n,
      feePerSettlementStroops: 1_000_000n,
    });
    expect(
      facilitatorConfig({ ...mainnet, SETTLEMENT_PAUSED: "true", SELLER_DAILY_PAYMENTS: "5", SELLER_DAILY_FEE_XLM: "0.5", DAILY_FEE_BUDGET_XLM: "2.25", FEE_PER_SETTLEMENT_XLM: "0.0100000" }).spend,
    ).toEqual({ paused: true, sellerPayments: 5, sellerFeeStroops: 5_000_000n, dailyFeeStroops: 22_500_000n, feePerSettlementStroops: 100_000n });
    expect(() => facilitatorConfig({ ...mainnet, SETTLEMENT_PAUSED: "yes" })).toThrow(/SETTLEMENT_PAUSED must be true or false/);
    expect(() => facilitatorConfig({ ...mainnet, DAILY_FEE_BUDGET_XLM: "1.00000001" })).toThrow(/at most 7 decimals/);
    expect(() => facilitatorConfig({ ...mainnet, SELLER_DAILY_PAYMENTS: "-1" })).toThrow(code("INVALID_CONFIG"));
  });

  it("refuses a seller over its daily payment quota, and only that seller, until the next UTC day", () => {
    let now = 0;
    const guard = new SpendGuard({ ...limits, sellerPayments: 2 }, () => now);
    expect([guard.reserve(seller), guard.reserve(seller), guard.reserve(seller)]).toEqual([undefined, undefined, "seller_payment_quota_exceeded"]);
    expect(guard.reserve(other)).toBeUndefined();
    now = 86_400_000;
    expect(guard.reserve(seller)).toBeUndefined();
  });

  it("refuses a seller over its daily fee quota", () => {
    const guard = new SpendGuard({ ...limits, sellerFeeStroops: 2_500_000n });
    expect([guard.reserve(seller), guard.reserve(seller), guard.reserve(seller)]).toEqual([undefined, undefined, "seller_fee_quota_exceeded"]);
    expect(guard.reserve(other)).toBeUndefined();
  });

  it("refuses every seller once the global daily fee budget is spent", () => {
    const guard = new SpendGuard({ ...limits, dailyFeeStroops: 2_000_000n });
    expect([guard.reserve(seller), guard.reserve(other), guard.reserve(Keypair.random().publicKey())]).toEqual([undefined, undefined, "daily_fee_budget_exceeded"]);
  });

  it("gives back what a settlement that never reached the ledger reserved", () => {
    const guard = new SpendGuard({ ...limits, sellerPayments: 1 });
    expect(guard.reserve(seller)).toBeUndefined();
    guard.release(seller);
    expect(guard.reserve(seller)).toBeUndefined();
    expect(guard.reserve(seller)).toBe("seller_payment_quota_exceeded");
  });

  it("stops all settlement with the kill switch", () => {
    expect(new SpendGuard({ ...limits, paused: true }).reserve(seller)).toBe("settlement_paused");
  });
});

describe("RateLimiter", () => {
  it("caps verify and settle separately, per client, per minute", () => {
    let now = 0;
    const limiter = new RateLimiter({ verify: 3, settle: 1 }, () => now);
    expect([1, 2, 3, 4].map(() => limiter.allow("verify", "a"))).toEqual([true, true, true, false]);
    expect(limiter.allow("settle", "a")).toBe(true);
    expect(limiter.allow("settle", "a")).toBe(false);
    expect(limiter.allow("settle", "b")).toBe(true);
    now = 60_000;
    expect(limiter.allow("settle", "a")).toBe(true);
  });
});

describe("refusal", () => {
  const config = { network: "stellar:testnet" as const, payToAllowlist: [seller], assetAllowlist: [FX_TESTNET.xlm], minAmount: 100000n };
  const body = (requirements: Record<string, unknown>) => ({
    paymentPayload: {},
    paymentRequirements: { scheme: "exact", network: "stellar:testnet", payTo: seller, asset: FX_TESTNET.xlm, amount: "100000", ...requirements },
  });

  it("refuses before any RPC call what this instance does not settle", () => {
    expect(refusal(body({}), config)).toBeUndefined();
    expect(refusal(body({ payTo: Keypair.random().publicKey() }), config)).toBe("pay_to_not_allowed");
    expect(refusal(body({ amount: "99999" }), config)).toBe("amount_below_minimum");
    // A token anyone can mint meets any minimum, so the token itself has to be one this instance names.
    expect(refusal(body({ asset: FX_TESTNET.eurc, amount: "1000000000" }), config)).toBe("asset_not_allowed");
    expect(refusal(body({ asset: undefined }), config)).toBe("invalid_payment_requirements");
    expect(refusal(body({ network: "stellar:pubnet" }), config)).toBe("unsupported_network");
    expect(refusal(body({ amount: "1e6" }), config)).toBe("invalid_payment_requirements");
    expect(refusal("x", config)).toBe("invalid_request_body");
  });
});

describe("the facilitator app", () => {
  const servers: { close(): void }[] = [];
  afterEach(() => servers.splice(0).forEach((server) => server.close()));

  async function start(env: Record<string, string>, probe: ReadinessProbe) {
    const facilitator = createFacilitator(facilitatorConfig({ FACILITATOR_PRIVATE_KEYS: `${secret()},${secret()}`, ...env }), { probe });
    const server = facilitator.app.listen(0);
    servers.push(server);
    await new Promise((resolve) => server.once("listening", resolve));
    return { ...facilitator, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }
  const healthy: ReadinessProbe = {
    rpcHealthy: async () => true,
    balanceStroops: async () => 100_000_000n,
    contractExists: async () => true,
  };

  it("answers /health without touching the network", async () => {
    const { url } = await start({}, { ...healthy, rpcHealthy: () => Promise.reject(new Error("offline")) });
    const response = await fetch(`${url}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", network: "stellar:testnet" });
  });

  it("is ready when the RPC answers, every fee payer is funded and FxPay is on the ledger", async () => {
    const { url, feePayers } = await start({}, healthy);
    const response = await fetch(`${url}/ready`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ready: true,
      rpc: { ok: true },
      feePayers: feePayers.map((address) => ({ address, ok: true, xlm: "10" })),
      fxContract: { address: FX_TESTNET.fxContract, ok: true },
    });
  });

  it("answers 503 and says which check failed and what to do", async () => {
    let calls = 0;
    const { url, feePayers } = await start({ MIN_FEE_BALANCE_XLM: "5" }, {
      rpcHealthy: async () => true,
      balanceStroops: async (address) => (calls++, address === feePayers[0] ? 40_000_000n : undefined),
      contractExists: async () => false,
    });
    const response = await fetch(`${url}/ready`);
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.ready).toBe(false);
    expect(body.feePayers[0]).toMatchObject({ ok: false, xlm: "4", error: expect.stringMatching(/below the 5 XLM minimum/) });
    expect(body.feePayers[1]).toMatchObject({ ok: false, error: expect.stringMatching(/does not exist/) });
    expect(body.fxContract.error).toMatch(/TTL expired/);
    // A host polling /ready every few seconds reuses the last answer instead of hitting the RPC again.
    await fetch(`${url}/ready`);
    expect(calls).toBe(2);
  });

  it("refuses a seller outside the allowlist, and rate-limits settle on its own cap", async () => {
    const { url } = await start({ PAY_TO_ALLOWLIST: seller, SETTLE_RATE_LIMIT: "1" }, healthy);
    const post = (path: string) =>
      fetch(`${url}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          paymentPayload: {},
          paymentRequirements: { scheme: "exact", network: "stellar:testnet", payTo: Keypair.random().publicKey(), asset: FX_TESTNET.xlm, amount: "1" },
        }),
      }).then(async (response) => ({ status: response.status, body: await response.json() }));
    expect(await post("verify")).toEqual({ status: 200, body: { isValid: false, invalidReason: "pay_to_not_allowed" } });
    expect((await post("settle")).body.errorReason).toBe("pay_to_not_allowed");
    expect(await post("settle")).toMatchObject({ status: 429, body: { errorReason: "rate_limited" } });
    expect((await post("verify")).status).toBe(200);
  });

  it("refuses a seller over its quota before the facilitator spends a fee, and everything while paused", async () => {
    const post = (url: string, path: string, payTo = seller) =>
      fetch(`${url}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // `upto` is a scheme nothing registered: reaching the facilitator answers 503, so a 200 refusal proves
        // the request stopped before any scheme, RPC call or fee.
        body: JSON.stringify({
          paymentPayload: { x402Version: 2 },
          paymentRequirements: { scheme: "upto", network: "stellar:testnet", payTo, asset: FX_TESTNET.xlm, amount: "1" },
        }),
      }).then(async (response) => ({ status: response.status, body: await response.json() }));

    const limited = await start({ SELLER_DAILY_PAYMENTS: "1" }, healthy);
    // The first settlement reaches the facilitator, fails before the ledger and gives its reservation back.
    expect((await post(limited.url, "settle")).status).toBe(503);
    expect((await post(limited.url, "settle")).status).toBe(503);
    // A seller whose daily fee quota cannot cover one more settlement is refused.
    const quota = await start({ SELLER_DAILY_FEE_XLM: "0.05", FEE_PER_SETTLEMENT_XLM: "0.1" }, healthy);
    expect((await post(quota.url, "settle")).body.errorReason).toBe("seller_fee_quota_exceeded");
    const budget = await start({ DAILY_FEE_BUDGET_XLM: "0.05" }, healthy);
    expect(await post(budget.url, "settle")).toEqual({
      status: 200,
      body: { success: false, network: "stellar:testnet", transaction: "", errorReason: "daily_fee_budget_exceeded" },
    });

    const paused = await start({ SETTLEMENT_PAUSED: "true" }, healthy);
    expect((await post(paused.url, "settle")).body.errorReason).toBe("settlement_paused");
    expect(await post(paused.url, "verify")).toEqual({ status: 200, body: { isValid: false, invalidReason: "settlement_paused" } });
  });

  it("answers a payload that makes verification throw with a reason, not an error page", async () => {
    const { url } = await start({}, healthy);
    // x402Facilitator.verify throws for a scheme nothing registered.
    const response = await fetch(`${url}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        paymentPayload: { x402Version: 2 },
        paymentRequirements: { scheme: "upto", network: "stellar:testnet", payTo: seller, asset: FX_TESTNET.xlm, amount: "1" },
      }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ isValid: false, invalidReason: expect.stringMatching(/No facilitator registered for scheme: upto/) });
  });

  it("says at startup what it restricts, without any key", () => {
    const config = facilitatorConfig({ FACILITATOR_PRIVATE_KEY: secret(), NETWORK: "stellar:pubnet", FX_CONTRACT: FX_MAINNET_TEST, PAY_TO: seller });
    const line = startupLine(config, ["GABC"]);
    expect(line).toMatch(/payTo restricted to 1 seller\(s\), asset restricted to 3 token\(s\), minimum amount 100000/);
    expect(line).not.toMatch(/S[A-Z2-7]{55}/);
  });
});

describe("keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "local402-keys-"));

  it("fills the empty line .env.example ships, and never replaces keys that may hold funds", () => {
    const file = join(dir, ".env");
    writeFileSync(file, "NETWORK=stellar:testnet\nFACILITATOR_PRIVATE_KEYS=\nPORT=4022\n");
    const keys = newKeys(2).map((key) => key.secret());
    writeKeys(file, keys);
    expect(readFileSync(file, "utf8")).toBe(`NETWORK=stellar:testnet\nFACILITATOR_PRIVATE_KEYS=${keys.join(",")}\nPORT=4022\n`);
    expect(() => writeKeys(file, [secret()])).toThrow(/already has facilitator keys/);
    expect(facilitatorConfig({ FACILITATOR_PRIVATE_KEYS: keys.join(",") }).secrets).toEqual(keys);
  });

  it("creates the file when there is none, and bounds the count", () => {
    const file = join(dir, "new.env");
    writeKeys(file, [secret()]);
    expect(readFileSync(file, "utf8")).toMatch(/^FACILITATOR_PRIVATE_KEYS=S[A-Z2-7]{55}\n$/);
    expect(() => newKeys(0)).toThrow(code("INVALID_CONFIG"));
    expect(() => newKeys(21)).toThrow(/from 1 to 20/);
  });
});
