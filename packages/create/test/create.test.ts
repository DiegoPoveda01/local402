import { readFileSync } from "node:fs";
import { Account, Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  APP_DEPENDENCIES,
  appFiles,
  type Balance,
  buyerLimit,
  checkMainnet,
  DEFAULT_DIR,
  explorer,
  friendbot,
  FXPAY_MAINNET,
  horizonBalances,
  MAINNET_USDC,
  mainnetAccounts,
  newKeys,
  parseArgs,
  step,
  testnetAccounts,
  trustUsdc,
  usdcToBuy,
  waitFor402,
  type Ledger,
} from "../src/index.js";

describe("parseArgs", () => {
  it("defaults to local402-app at 50 CLP with install", () => {
    expect(parseArgs([])).toEqual({ dir: DEFAULT_DIR, price: "50 CLP", install: true, help: false, mainnet: false });
  });

  it("takes a dir, a price in either form and --no-install", () => {
    expect(parseArgs(["shop", "--price", "1.20 eur", "--no-install"])).toEqual({ dir: "shop", price: "1.20 EUR", install: false, help: false, mainnet: false });
    expect(parseArgs(["--price=0.5 UF"]).price).toBe("0.5 CLF");
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  it("refuses a bad price, a missing value and unknown flags before creating anything", () => {
    expect(() => parseArgs(["--price", "fifty"])).toThrow(/Invalid local price/);
    expect(() => parseArgs(["--price", "0 CLP"])).toThrow(/greater than zero/);
    expect(() => parseArgs(["--price"])).toThrow(/needs a value/);
    expect(() => parseArgs(["--testnet"])).toThrow(/Unknown option --testnet/);
  });

  it("goes to mainnet only with --mainnet spelled exactly", () => {
    expect(parseArgs(["--mainnet"]).mainnet).toBe(true);
    for (const near of ["--Mainnet", "--mainnet=true", "--main-net", "--pubnet"]) {
      expect(() => parseArgs([near])).toThrow(/Unknown option/);
    }
  });
});

describe("appFiles", () => {
  const keys = newKeys();
  const files = appFiles("My Shop!", "1.20 EUR", testnetAccounts(keys), "q".repeat(64));

  it("writes a runnable package with the published dependencies", () => {
    const pkg = JSON.parse(files["package.json"]);
    expect(pkg.name).toBe("my-shop");
    expect(pkg.scripts.start).toBe("node --env-file=.env --import tsx server.ts");
    expect(pkg.dependencies).toEqual(APP_DEPENDENCIES);
    expect(appFiles("!!!", "50 CLP", testnetAccounts(keys))["package.json"]).toContain(`"name": "${DEFAULT_DIR}"`);
  });

  it("prices the route as the seller wrote it and runs its own facilitator", () => {
    expect(files["server.ts"]).toContain('const PRICE = "1.20 EUR";');
    expect(files["server.ts"]).toContain("createFacilitator(facilitatorConfig(");
    expect(files["server.ts"]).toContain('"GET /hello": localRoute(PRICE');
    expect(files["server.ts"]).toContain('const NETWORK = "stellar:testnet";');
    expect(files[".env"]).toContain("NETWORK=stellar:testnet");
    expect(files[".env"]).not.toContain("FX_CONTRACT");
  });

  it("on mainnet writes the seller's address only, the pubnet network, the FxPay contract and a warning", () => {
    const seller = Keypair.random().publicKey();
    const main = appFiles("shop", "50 CLP", { payTo: seller, facilitatorSecret: keys.facilitator.secret() }, "q".repeat(64), "stellar:pubnet");
    expect(main[".env"]).toMatch(/^# Stellar MAINNET/);
    expect(main[".env"]).toContain(`PAY_TO=${seller}`);
    expect(main[".env"]).toContain("NETWORK=stellar:pubnet");
    expect(main[".env"]).toContain(`FX_CONTRACT=${FXPAY_MAINNET}`);
    expect(main[".env"]).not.toMatch(/SELLER_SECRET|BUYER_SECRET/);
    expect(main["server.ts"]).toContain('const NETWORK = "stellar:pubnet";');
    expect(main["server.ts"]).toContain("local402Server(\"http://localhost:4022\", NETWORK)");
    expect(main["README.md"]).toContain("on Stellar mainnet");
    expect(main["README.md"]).not.toContain(keys.facilitator.secret());
  });

  it("keeps the secrets in a gitignored .env and out of every other file", () => {
    expect(files[".gitignore"]).toContain(".env");
    expect(files[".env"]).toContain(`PAY_TO=${keys.seller.publicKey()}`);
    expect(files[".env"]).toContain(`FACILITATOR_PRIVATE_KEYS=${keys.facilitator.secret()}`);
    expect(files[".env"]).toContain(`BUYER_SECRET=${keys.buyer.secret()}`);
    expect(files[".env"]).toContain(`LOCAL402_QUOTE_SECRET=${"q".repeat(64)}`);
    for (const [name, text] of Object.entries(files)) {
      if (name === ".env") continue;
      for (const key of [keys.seller, keys.facilitator, keys.buyer]) expect(text).not.toContain(key.secret());
    }
  });

  it("installs the versions the workspace publishes", () => {
    for (const name of ["server", "facilitator"]) {
      const { version } = JSON.parse(readFileSync(`packages/${name}/package.json`, "utf8"));
      expect(APP_DEPENDENCIES[`local402-${name}` as keyof typeof APP_DEPENDENCIES]).toBe(`^${version}`);
    }
  });
});

describe("friendbot", () => {
  const address = Keypair.random().publicKey();

  it("funds, and accepts an account that already exists", async () => {
    const ok = vi.fn(async () => new Response("{}", { status: 200 }));
    await friendbot(address, ok as unknown as typeof fetch, 0);
    expect(ok).toHaveBeenCalledOnce();
    const exists = vi.fn(async () => new Response("createAccountAlreadyExist", { status: 400 }));
    await friendbot(address, exists as unknown as typeof fetch, 0);
  });

  it("retries, then names Friendbot and the last answer", async () => {
    const flaky = vi.fn().mockRejectedValueOnce(new Error("socket hang up")).mockResolvedValueOnce(new Response("", { status: 200 }));
    await friendbot(address, flaky as unknown as typeof fetch, 0);
    expect(flaky).toHaveBeenCalledTimes(2);
    const down = vi.fn(async () => new Response("bad gateway", { status: 502 }));
    await expect(friendbot(address, down as unknown as typeof fetch, 0)).rejects.toThrow(/Friendbot did not fund .* after 3 attempts \(HTTP 502\)/);
    expect(down).toHaveBeenCalledTimes(3);
  });
});

describe("trustUsdc", () => {
  const account = Keypair.random();
  const ledger = (sent: ReturnType<TransactionBuilder["build"]>[]): Ledger => ({
    loadAccount: async (address) => new Account(address, "1"),
    submitTransaction: async (tx) => {
      sent.push(tx);
      return { hash: "abc" };
    },
  });

  it("adds the trustline, signed by the account", async () => {
    const sent: ReturnType<TransactionBuilder["build"]>[] = [];
    expect(await trustUsdc(ledger(sent), account)).toBe("abc");
    const tx = TransactionBuilder.fromXDR(sent[0].toXDR(), Networks.TESTNET) as ReturnType<TransactionBuilder["build"]>;
    expect(tx.operations.map((op) => op.type)).toEqual(["changeTrust"]);
    expect(tx.signatures).toHaveLength(1);
  });

  it("buys USDC with XLM in the same transaction", async () => {
    const sent: ReturnType<TransactionBuilder["build"]>[] = [];
    await trustUsdc(ledger(sent), account, "0.2");
    expect(sent[0].operations.map((op) => op.type)).toEqual(["changeTrust", "pathPaymentStrictReceive"]);
    expect(sent[0].operations[1]).toMatchObject({ destAmount: "0.2000000", destination: account.publicKey() });
  });
});

describe("helpers", () => {
  it("buys twice the quote plus 0.1 USDC", () => {
    expect(usdcToBuy("481326")).toBe("0.1962652");
    expect(usdcToBuy(45_000_000n)).toBe("9.1");
    expect(usdcToBuy("0")).toBe("0.1");
  });

  it("gives the buyer 5% over the price, rounded up", () => {
    expect(buyerLimit("50 CLP")).toBe("52.5 CLP");
    expect(buyerLimit("1.20 EUR")).toBe("1.26 EUR");
    expect(buyerLimit("0.015 UF")).toBe("0.016 CLF");
  });

  it("links to stellar.expert on the network paid on", () => {
    expect(explorer("ab")).toBe("https://stellar.expert/explorer/testnet/tx/ab");
    expect(explorer("ab", "stellar:pubnet")).toBe("https://stellar.expert/explorer/public/tx/ab");
  });

  it("step logs ok, or FAIL and the step name in the error", async () => {
    const lines: string[] = [];
    expect(await step("one", async () => 1, (line) => lines.push(line))).toBe(1);
    await expect(step("two", async () => Promise.reject(new Error("boom")), (line) => lines.push(line))).rejects.toThrow("two: boom");
    expect(lines).toEqual(["ok    one", "FAIL  two"]);
  });

  it("waitFor402 waits through errors and gives up with the last answer", async () => {
    const answers = vi.fn().mockRejectedValueOnce(new Error("ECONNREFUSED")).mockResolvedValueOnce(new Response("", { status: 402 }));
    await waitFor402("http://x/hello", 5_000, answers as unknown as typeof fetch);
    expect(answers).toHaveBeenCalledTimes(2);
    const free = vi.fn(async () => new Response("", { status: 200 }));
    await expect(waitFor402("http://x/hello", 50, free as unknown as typeof fetch)).rejects.toThrow(/did not answer 402 .*HTTP 200/);
  });
});

describe("main --no-install", () => {
  it("funds the three accounts, adds the seller trustline and writes the app, with the secrets only in .env", async () => {
    const { mkdtempSync, readdirSync, readFileSync: read } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { main } = await import("../src/main.js");
    const dir = join(mkdtempSync(join(tmpdir(), "create-local402-")), "shop");
    const funded: string[] = [];
    const sent: ReturnType<TransactionBuilder["build"]>[] = [];
    const ledger: Ledger = { loadAccount: async (a) => new Account(a, "1"), submitTransaction: async (tx) => (sent.push(tx), { hash: "cd" }) };
    vi.spyOn(console, "log").mockImplementation(() => {});
    await main([dir, "--price", "1.20 eur", "--no-install"], { ledger, fund: async (a) => void funded.push(a), interactive: false });
    expect(new Set(funded).size).toBe(3);
    expect(sent).toHaveLength(1);
    expect(readdirSync(dir).sort()).toEqual([".env", ".gitignore", "README.md", "package.json", "server.ts"]);
    expect(read(join(dir, "server.ts"), "utf8")).toContain('const PRICE = "1.20 EUR";');
    await expect(main([dir, "--no-install"], { ledger, fund: async () => {}, interactive: false })).rejects.toThrow(/already exists and is not empty/);
    vi.restoreAllMocks();
  });

  it("installs, starts, quotes, buys USDC and pays with USDC and XLM, stopping the app at the end", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { main } = await import("../src/main.js");
    const dir = join(mkdtempSync(join(tmpdir(), "create-local402-")), "app");
    const sent: ReturnType<TransactionBuilder["build"]>[] = [];
    const ledger: Ledger = { loadAccount: async (a) => new Account(a, "1"), submitTransaction: async (tx) => (sent.push(tx), { hash: "ef" }) };
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    vi.stubGlobal("fetch", async () => new Response("", { status: 402 }));
    const events: string[] = [];
    const paid = { transaction: "ab".repeat(32), explorerUrl: explorer("ab".repeat(32)) };
    await main([dir], {
      ledger,
      fund: async () => {},
      interactive: false,
      install: () => void events.push("install"),
      startApp: () => (events.push("start"), { output: () => "", stop: () => void events.push("stop") }),
      buyer: (payWith) => ({ quote: async () => ({ amount: "527043" }), pay: async () => (events.push(`pay ${payWith}`), paid) }) as never,
    });
    expect(events).toEqual(["install", "start", "pay USDC", "pay XLM", "stop"]);
    expect(sent[1].operations[1]).toMatchObject({ destAmount: "0.2054086" });
    expect(lines).toContain("      0.0527043 USDC");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
});

const usdc = (balance: string): Balance => ({ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: MAINNET_USDC.issuer, balance });
const xlm = (balance: string): Balance => ({ asset_type: "native", balance });

describe("mainnet accounts", () => {
  const seller = Keypair.random();
  const facilitator = Keypair.random();
  const buyer = Keypair.random();
  const env = { PAY_TO: seller.publicKey(), FACILITATOR_PRIVATE_KEYS: facilitator.secret(), BUYER_SECRET: buyer.secret() };

  it("reads the seller's address, the facilitator and an optional buyer from the environment", () => {
    expect(mainnetAccounts(env)).toEqual({ payTo: seller.publicKey(), facilitatorSecret: facilitator.secret(), buyerSecret: buyer.secret() });
    expect(mainnetAccounts({ ...env, BUYER_SECRET: "" }).buyerSecret).toBeUndefined();
  });

  it("names every missing or malformed account at once", () => {
    expect(() => mainnetAccounts({})).toThrow(/PAY_TO must be[\s\S]*FACILITATOR_PRIVATE_KEYS must be/);
    expect(() => mainnetAccounts({ ...env, PAY_TO: seller.secret() })).toThrow(/PAY_TO must be the seller's address/);
    expect(() => mainnetAccounts({ ...env, BUYER_SECRET: buyer.publicKey() })).toThrow(/BUYER_SECRET must be a secret key/);
  });

  const ledger = (accounts: Record<string, Balance[]>) => async (address: string) => accounts[address];
  const accounts = mainnetAccounts(env);

  it("passes when the seller trusts USDC, the facilitator has XLM for fees and the buyer has USDC", async () => {
    const result = await checkMainnet(
      accounts,
      ledger({ [seller.publicKey()]: [xlm("2"), usdc("0")], [facilitator.publicKey()]: [xlm("3")], [buyer.publicKey()]: [xlm("2"), usdc("0.5")] }),
    );
    expect(result).toEqual({ problems: [], buyerUsdc: 0.5 });
  });

  it("says everything that is missing, account by account", async () => {
    const missing = await checkMainnet(accounts, ledger({}));
    expect(missing.problems).toEqual([
      expect.stringMatching(/seller .* does not exist on mainnet/),
      expect.stringMatching(/facilitator .* does not exist on mainnet: send it at least 3 XLM/),
      expect.stringMatching(/buyer .* does not exist on mainnet/),
    ]);
    const short = await checkMainnet(
      accounts,
      ledger({ [seller.publicKey()]: [xlm("2")], [facilitator.publicKey()]: [xlm("2.9")], [buyer.publicKey()]: [xlm("5"), usdc("0")] }),
    );
    expect(short.problems).toEqual([
      expect.stringMatching(/seller .* has no USDC trustline/),
      expect.stringMatching(/facilitator .* holds 2.9 XLM, needs at least 3/),
      expect.stringMatching(/buyer .* holds no USDC/),
    ]);
  });

  it("does not take USDC from another issuer for Circle's", async () => {
    const fake = { ...usdc("100"), asset_issuer: Keypair.random().publicKey() };
    const { problems } = await checkMainnet({ ...accounts, buyerSecret: undefined }, ledger({ [seller.publicKey()]: [fake], [facilitator.publicKey()]: [xlm("10")] }));
    expect(problems).toEqual([expect.stringMatching(/seller .* has no USDC trustline/)]);
  });

  it("reads balances from Horizon, an unknown account as undefined", async () => {
    const found = vi.fn(async () => Response.json({ balances: [xlm("1")] }));
    expect(await horizonBalances("https://h", found as unknown as typeof fetch)(seller.publicKey())).toEqual([xlm("1")]);
    expect(found).toHaveBeenCalledWith(`https://h/accounts/${seller.publicKey()}`, expect.anything());
    const unknown = vi.fn(async () => new Response("", { status: 404 }));
    expect(await horizonBalances("https://h", unknown as unknown as typeof fetch)(seller.publicKey())).toBeUndefined();
    const down = vi.fn(async () => new Response("", { status: 503 }));
    await expect(horizonBalances("https://h", down as unknown as typeof fetch)(seller.publicKey())).rejects.toThrow(/HTTP 503/);
  });
});

describe("main --mainnet", () => {
  const seller = Keypair.random();
  const facilitator = Keypair.random();
  const buyer = Keypair.random();
  const env = { PAY_TO: seller.publicKey(), FACILITATOR_PRIVATE_KEYS: facilitator.secret(), BUYER_SECRET: buyer.secret() };
  const funded = { [seller.publicKey()]: [usdc("0")], [facilitator.publicKey()]: [xlm("5")], [buyer.publicKey()]: [usdc("0.2")] };
  const noLedger: Ledger = {
    loadAccount: async () => Promise.reject(new Error("mainnet signs nothing here")),
    submitTransaction: async () => Promise.reject(new Error("mainnet submits nothing here")),
  };

  async function tempDir(name: string) {
    const { mkdtempSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    return join(mkdtempSync(join(tmpdir(), "create-local402-")), name);
  }

  it("stops before writing anything, with no Friendbot, when an account is not ready", async () => {
    const { existsSync } = await import("node:fs");
    const { main } = await import("../src/main.js");
    const dir = await tempDir("shop");
    const fund = vi.fn(async () => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(
      main([dir, "--mainnet", "--no-install"], { env, ledger: noLedger, fund, balances: async (a) => (a === seller.publicKey() ? [xlm("2")] : funded[a]), interactive: false }),
    ).rejects.toThrow(/nothing was written:\n {2}- seller .* has no USDC trustline/);
    expect(existsSync(dir)).toBe(false);
    expect(fund).not.toHaveBeenCalled();
    await expect(main([dir, "--mainnet"], { env: {}, ledger: noLedger, fund, interactive: false })).rejects.toThrow(/needs your own accounts/);
    vi.restoreAllMocks();
  });

  it("writes a pubnet app and pays it once with USDC, signing nothing itself", async () => {
    const { readFileSync: read } = await import("node:fs");
    const { join } = await import("node:path");
    const { main } = await import("../src/main.js");
    const dir = await tempDir("shop");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    vi.stubGlobal("fetch", async () => new Response("", { status: 402 }));
    const events: string[] = [];
    const paid = { transaction: "ab".repeat(32), explorerUrl: explorer("ab".repeat(32), "stellar:pubnet") };
    await main([dir, "--mainnet"], {
      env,
      ledger: noLedger,
      balances: async (a) => funded[a],
      interactive: false,
      install: () => void events.push("install"),
      startApp: () => (events.push("start"), { output: () => "", stop: () => void events.push("stop") }),
      buyer: (payWith) => ({ quote: async () => ({ amount: "560000" }), pay: async () => (events.push(`pay ${payWith}`), paid) }) as never,
    });
    expect(events).toEqual(["install", "start", "pay USDC", "stop"]);
    expect(read(join(dir, ".env"), "utf8")).toContain("NETWORK=stellar:pubnet");
    expect(lines).toContain(`  https://stellar.expert/explorer/public/tx/${"ab".repeat(32)}`);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("refuses to pay when the buyer holds less USDC than the quote", async () => {
    const { main } = await import("../src/main.js");
    const dir = await tempDir("shop");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => new Response("", { status: 402 }));
    const pay = vi.fn();
    const stop = vi.fn();
    await expect(
      main([dir, "--mainnet"], {
        env,
        ledger: noLedger,
        balances: async (a) => (a === buyer.publicKey() ? [usdc("0.01")] : funded[a]),
        interactive: false,
        install: () => {},
        startApp: () => ({ output: () => "", stop }),
        buyer: () => ({ quote: async () => ({ amount: "560000" }), pay }) as never,
      }),
    ).rejects.toThrow(/holds 0.01 USDC and the route costs 0.056 USDC/);
    expect(pay).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("without BUYER_SECRET checks the 402 and pays nothing", async () => {
    const { main } = await import("../src/main.js");
    const dir = await tempDir("shop");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => new Response("", { status: 402 }));
    const buyerFn = vi.fn();
    await main([dir, "--mainnet"], {
      env: { ...env, BUYER_SECRET: undefined },
      ledger: noLedger,
      balances: async (a) => funded[a],
      interactive: false,
      install: () => {},
      startApp: () => ({ output: () => "", stop: () => {} }),
      buyer: buyerFn,
    });
    expect(buyerFn).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
});
