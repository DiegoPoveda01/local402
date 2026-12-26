// Fires every alert of the runbook on purpose and checks that it clears: npx tsx scripts/alerts/drill.ts
//
// Real facilitators, a real seller and real payments on testnet, with throwaway accounts from friendbot. What is
// simulated is only the fault: a feed read with an old date or a shifted price, an RPC that rejects submissions.
// Each alert is read the way the scheduled monitor reads it, by running scripts/alerts/check.ts against /status.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { paymentMiddleware } from "@x402/express";
import { Local402Client } from "@local402/client";
import { createFacilitator, facilitatorConfig, OracleGuard } from "@local402/facilitator";
import { REFLECTOR_CEX, ReflectorFiatOracle, type FiatRate, type FiatRateSource } from "@local402/pricing";
import { local402Server, localRoute } from "@local402/server";

const NETWORK = "stellar:testnet";
const TESTNET_RPC = "https://soroban-testnet.stellar.org";
/** The testnet demo's seller: it already has the USDC trustline a payee needs. */
const SELLER = "GACIJQWPDL3WKWI3MWLMBSK35DCTOTCB74AUKJCUMCTINM2RNRCOTGVY";
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function funded(): Promise<Keypair> {
  const keypair = Keypair.random();
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`);
    if (response.ok) return keypair;
    if (attempt === 5) throw new Error(`friendbot answered ${response.status}`);
    await sleep(attempt * 3_000);
  }
}

async function send(from: Keypair, to: string, amount: string): Promise<string> {
  const tx = new TransactionBuilder(await horizon.loadAccount(from.publicKey()), { fee: "10000", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: to, asset: Asset.native(), amount }))
    .setTimeout(60)
    .build();
  tx.sign(from);
  return (await horizon.submitTransaction(tx)).hash;
}

async function listen(app: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A facilitator with its own fee payer, and a seller charging 50 CLP that settles through it. */
async function service(options: { env?: Record<string, string>; guard?: OracleGuard; feePayer?: Keypair } = {}) {
  const feePayer = options.feePayer ?? (await funded());
  const config = facilitatorConfig({ NETWORK, FACILITATOR_PRIVATE_KEYS: feePayer.secret(), PAY_TO: SELLER, ...options.env });
  const facilitator = createFacilitator(config, { oracleGuard: options.guard });
  const url = await listen(facilitator.app);
  const seller = express();
  seller.use(paymentMiddleware({ "GET /data": localRoute("50 CLP", { payTo: SELLER, network: NETWORK, quoteSecret: false }) }, local402Server(url, NETWORK)));
  seller.get("/data", (_req, res) => void res.json({ ok: true }));
  return { facilitator, url, resource: `${await listen(seller)}/data` };
}

/** Runs the monitor's own check against a facilitator and returns its exit code and output. */
function check(url: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", "tsx", "scripts/alerts/check.ts", url], (error, stdout) => resolve({ code: error ? Number(error.code) : 0, output: stdout.trim() }));
  });
}

/** One alert's log lines, printed together because the scenarios run at the same time. */
type Log = (line: string) => void;
function expect(ok: boolean, what: string): void {
  if (!ok) throw new Error(`expected ${what}`);
}

async function fires(log: Log, name: string, url: string): Promise<void> {
  const { code, output } = await check(url);
  for (const line of output.split("\n")) log(`  check  ${line}`);
  expect(code === 1 && output.includes(`ALERT  ${name}`), `the check to fail with ${name}`);
}

const payer = await funded();
const pay = async (resource: string, from = payer) => {
  const client = new Local402Client({ secret: from.secret(), network: NETWORK, payWith: "XLM", maxFxPremiumBps: 1_000_000 });
  return client.pay(resource).then(
    (result) => ("transaction" in result ? result.transaction : "free"),
    (error) => `refused: ${error instanceof Error ? error.message.split("\n")[0] : error}`,
  );
};
const balance = async (of: Keypair) => (await horizon.loadAccount(of.publicKey())).balances.find((line) => line.asset_type === "native")!.balance;

/** Reflector's real feeds, with a fault that can be switched on and off. */
function faulty(fault: (rate: FiatRate) => FiatRate) {
  const real = new ReflectorFiatOracle();
  const state = { broken: true };
  const fiat: FiatRateSource = { getRate: async (currency) => (state.broken ? fault(await real.getRate(currency)) : real.getRate(currency)) };
  return { state, guard: new OracleGuard({ fiat, exchange: new ReflectorFiatOracle(REFLECTOR_CEX) }) };
}

async function pausesFx(log: Log, alert: string, reason: string, fault: (rate: FiatRate) => FiatRate) {
  const { state, guard } = faulty(fault);
  const { facilitator, url, resource } = await service({ guard });
  const own = await funded(); // Pays only here, so its balance shows that a refused payment spends nothing.
  await fires(log, alert, url);
  const before = await balance(own);
  const refused = await pay(resource, own);
  log(`  exact-fx payment while paused: ${refused}`);
  expect(!/^[0-9a-f]{64}$/.test(refused), "the paused route to refuse the payment");
  expect((await facilitator.status()).exactFx.reason === reason, `exact-fx paused with ${reason}`);
  expect((await balance(own)) === before, "the payer to keep every stroop");
  state.broken = false;
  await sleep(31_000); // The guard reads the feeds at most every 30 seconds.
  const status = await facilitator.status();
  expect(!status.exactFx.paused && !status.alerts.length, "exact-fx to resume by itself with no alerts");
  const paid = await pay(resource, own);
  log(`  feed back to normal: exact-fx resumed by itself, paid in ${paid}`);
  expect(/^[0-9a-f]{64}$/.test(paid), "an exact-fx payment after the pause");
}

const scenarios: Record<string, (log: Log) => Promise<void>> = {
  oracle_stale: (log) => pausesFx(log, "oracle_stale", "exact_fx_paused_oracle_stale", (rate) => ({ ...rate, timestamp: rate.timestamp - 1_200 })),

  oracle_disagreement: (log) =>
    pausesFx(log, "oracle_disagreement", "exact_fx_paused_oracle_disagreement", (rate) => ({ ...rate, usdPerUnit: (rate.usdPerUnit * 103n) / 100n })),

  async fee_balance_low(log) {
    const feePayer = await funded();
    const { facilitator, url } = await service({ feePayer });
    expect(!(await facilitator.status()).alerts.length, "no alert while the key is funded");
    log(`  drained the fee payer to about 3 XLM in ${await send(feePayer, payer.publicKey(), "9997")}`);
    await sleep(6_000);
    await fires(log, "fee_balance_low", url);
    log(`  topped it up in ${await send(payer, feePayer.publicKey(), "50")}`);
    await sleep(6_000);
    expect(!(await facilitator.status()).alerts.length, "the alert to clear after the top-up");
    log("  cleared");
  },

  async settlement_failed(log) {
    // Everything but the submission goes through to the real RPC, so the payment verifies and then cannot settle.
    const rpc = express();
    rpc.use(express.json({ limit: "1mb" }));
    rpc.post("/", async (req, res) => {
      if (req.body.method === "sendTransaction") {
        res.json({ jsonrpc: "2.0", id: req.body.id, result: { status: "TRY_AGAIN_LATER", hash: "0".repeat(64), latestLedger: 1, latestLedgerCloseTime: "0" } });
        return;
      }
      const upstream = await fetch(TESTNET_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req.body) });
      res.status(upstream.status).type("json").send(await upstream.text());
    });
    const { facilitator, url, resource } = await service({ env: { RPC_URL: await listen(rpc) } });
    log(`  payment against an RPC that rejects submissions: ${await pay(resource)}`);
    await fires(log, "settlement_failed", url);
    expect((await facilitator.status()).outcomes.errorRate === 1, "an error rate of 100%");
  },

  async quota_tripped(log) {
    const { facilitator, url, resource } = await service({ env: { SELLER_DAILY_PAYMENTS: "1" } });
    const first = await pay(resource);
    log(`  first payment, inside a quota of 1: ${first}`);
    expect(/^[0-9a-f]{64}$/.test(first), "the first payment to settle");
    expect(!(await facilitator.status()).alerts.length, "no alert inside the quota");
    log(`  second payment: ${await pay(resource)}`);
    await fires(log, "quota_tripped", url);
  },

  async not_ready(log) {
    const { url } = await service({ env: { FX_CONTRACT: "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR" } });
    await fires(log, "not_ready", url);
  },

  async service_down(log) {
    await fires(log, "service_down", "http://127.0.0.1:47999");
  },
};

console.log = () => {}; // The facilitators' own request log; the drill prints through process.stdout.
const failures = await Promise.all(
  Object.entries(scenarios).map(async ([name, run]) => {
    const lines: string[] = [];
    const error = await run((line) => lines.push(line)).then(
      () => undefined,
      (thrown) => thrown as Error,
    );
    process.stdout.write(`${error ? "FAIL " : "fired"}  ${name}\n${lines.join("\n")}\n${error ? `  ${error.stack}\n` : ""}\n`);
    return error;
  }),
);
const failed = failures.filter(Boolean).length;
process.stdout.write(`${failures.length - failed} of ${failures.length} alerts fired on purpose\n`);
process.exit(failed ? 1 : 0);
