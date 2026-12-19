// create-local402: a first paid route in one command, on Stellar testnet.
//
// It creates three testnet accounts with Friendbot (the seller, the facilitator that pays the network fees and a
// buyer), gives the seller and the buyer a USDC trustline, writes an Express app that sells one route priced in the
// seller's currency, starts it and pays it twice: with USDC through `exact` and with XLM through `exact-fx`.
// Everything here is testnet: the secrets it writes to `.env` hold no real funds.
//
// With `--mainnet` it brings no accounts of its own and calls no Friendbot: the seller, the facilitator and,
// optionally, a buyer come from the environment, and it checks them on the ledger before writing anything,
// saying everything that is missing at once rather than failing halfway.
import { randomBytes } from "node:crypto";
import { Asset, Horizon, Keypair, Networks, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { parseLocalPrice } from "@local402/pricing";

/** Circle's testnet USDC, the asset `exact` settles in on stellar:testnet. */
export const TESTNET_USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
export const HORIZON_TESTNET = "https://horizon-testnet.stellar.org";
/** Circle's USDC on mainnet, the asset `exact` settles in on stellar:pubnet. */
export const MAINNET_USDC = new Asset("USDC", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
export const HORIZON_MAINNET = "https://horizon.stellar.org";
/** Local402's verified FxPay deployment on mainnet; the facilitator needs it named on stellar:pubnet. */
export const FXPAY_MAINNET = "CA6Z4E55YN6LZEXBQPFCWUIMUJGAV42RLHYWWZ6SNIP4E73R2I2PUGHD";
/** What the facilitator's account must hold: its 2 XLM fee minimum plus the 1 XLM base reserve. */
export const FACILITATOR_MIN_XLM = 3;
export type AppNetwork = "stellar:testnet" | "stellar:pubnet";
export const DEFAULT_PRICE = "50 CLP";
export const DEFAULT_DIR = "local402-app";
export const SELLER_PORT = 4021;
export const FACILITATOR_PORT = 4022;

/** Versions the generated app installs. A test keeps them in step with the workspace. */
export const APP_DEPENDENCIES = {
  "@x402/express": "2.25.0",
  express: "^5.1.0",
  "local402-facilitator": "^1.4.0",
  "local402-server": "^1.4.0",
  tsx: "^4.20.5",
};

export interface Options {
  dir: string;
  /** As the seller writes it, e.g. "50 CLP" or "1.20 EUR". */
  price: string;
  install: boolean;
  help: boolean;
  /** Only with `--mainnet`, spelled exactly; anything else stays on testnet. */
  mainnet: boolean;
}

export const USAGE = `Usage: npm create local402 [dir] -- [--price "${DEFAULT_PRICE}"] [--no-install] [--mainnet]

Creates ${DEFAULT_DIR}/ (or [dir]) with an Express app that sells GET /hello on Stellar testnet,
priced in your currency and paid in USDC, XLM or EURC. Then it starts the app and pays it
with USDC (exact) and with XLM (exact-fx), printing both transaction links.

--price       the price per request in your currency, e.g. "50 CLP", "1.20 EUR", "0.01 UF"
--no-install  write the files only: no npm install, no test payments
--mainnet     real funds, your own accounts, no Friendbot. Reads PAY_TO (the seller, with a USDC
              trustline), FACILITATOR_PRIVATE_KEYS (pays the fees, at least ${FACILITATOR_MIN_XLM} XLM) and, to pay
              the route once with USDC, BUYER_SECRET (with USDC) from the environment`;

export function parseArgs(args: string[]): Options {
  const options: Options = { dir: DEFAULT_DIR, price: DEFAULT_PRICE, install: true, help: false, mainnet: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--no-install") options.install = false;
    else if (arg === "--mainnet") options.mainnet = true;
    else if (arg === "--price") {
      const value = args[++i];
      if (!value) throw new Error('--price needs a value, e.g. --price "50 CLP"');
      options.price = value;
    } else if (arg.startsWith("--price=")) options.price = arg.slice("--price=".length);
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}\n\n${USAGE}`);
    else options.dir = arg;
  }
  // Fails here, before any account is created, on a price the seller could not sell at.
  const { amount, currency } = parseLocalPrice(options.price);
  options.price = `${amount} ${currency}`;
  return options;
}

export interface AppKeys {
  seller: Keypair;
  facilitator: Keypair;
  buyer: Keypair;
}

export function newKeys(): AppKeys {
  return { seller: Keypair.random(), facilitator: Keypair.random(), buyer: Keypair.random() };
}

/** The accounts the app is written for. On mainnet the seller is an address only: nothing here signs for it. */
export interface AppAccounts {
  payTo: string;
  sellerSecret?: string;
  facilitatorSecret: string;
  buyerSecret?: string;
}

export function testnetAccounts(keys: AppKeys): AppAccounts {
  return { payTo: keys.seller.publicKey(), sellerSecret: keys.seller.secret(), facilitatorSecret: keys.facilitator.secret(), buyerSecret: keys.buyer.secret() };
}

/** Reads the mainnet accounts from the environment, naming every one that is missing or malformed. */
export function mainnetAccounts(env: Record<string, string | undefined>): AppAccounts {
  const payTo = env.PAY_TO?.trim() ?? "";
  const facilitatorSecret = env.FACILITATOR_PRIVATE_KEYS?.trim() ?? "";
  const buyerSecret = env.BUYER_SECRET?.trim() || undefined;
  const problems: string[] = [];
  if (!StrKey.isValidEd25519PublicKey(payTo)) problems.push("PAY_TO must be the seller's address (G…), the account that receives the USDC");
  if (!StrKey.isValidEd25519SecretSeed(facilitatorSecret)) problems.push("FACILITATOR_PRIVATE_KEYS must be one secret key (S…), the account that pays the network fees");
  if (buyerSecret && !StrKey.isValidEd25519SecretSeed(buyerSecret)) problems.push("BUYER_SECRET must be a secret key (S…), or left unset to skip the test payment");
  if (problems.length) throw new Error(`--mainnet needs your own accounts in the environment:\n  - ${problems.join("\n  - ")}`);
  return { payTo, facilitatorSecret, buyerSecret };
}

export interface Balance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
}

/** An account's balances, or undefined if it does not exist. */
export type LoadBalances = (address: string) => Promise<Balance[] | undefined>;

export function horizonBalances(horizon = HORIZON_MAINNET, fetchFn: FetchFn = fetch): LoadBalances {
  return async (address) => {
    const response = await fetchFn(`${horizon}/accounts/${address}`, { signal: AbortSignal.timeout(30_000) });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`Horizon answered HTTP ${response.status} for ${address}`);
    return ((await response.json()) as { balances: Balance[] }).balances;
  };
}

const usdcOf = (balances: Balance[]) => balances.find((b) => b.asset_code === MAINNET_USDC.code && b.asset_issuer === MAINNET_USDC.issuer);
const xlmOf = (balances: Balance[]) => Number(balances.find((b) => b.asset_type === "native")?.balance ?? 0);

/**
 * Checks the mainnet accounts on the ledger: the seller exists with a USDC trustline, the facilitator holds
 * enough XLM for fees, and the buyer, if any, holds USDC. Returns every problem found, empty when all is set,
 * and the buyer's USDC so the payment can be checked against the quote before it is signed.
 */
export async function checkMainnet(accounts: AppAccounts, load: LoadBalances): Promise<{ problems: string[]; buyerUsdc?: number }> {
  const facilitator = Keypair.fromSecret(accounts.facilitatorSecret).publicKey();
  const buyer = accounts.buyerSecret ? Keypair.fromSecret(accounts.buyerSecret).publicKey() : undefined;
  const [seller, fees, payer] = await Promise.all([load(accounts.payTo), load(facilitator), buyer ? load(buyer) : undefined]);
  const problems: string[] = [];
  if (!seller) problems.push(`seller ${accounts.payTo} does not exist on mainnet: send it at least 2 XLM`);
  else if (!usdcOf(seller)) problems.push(`seller ${accounts.payTo} has no USDC trustline (${MAINNET_USDC.code}:${MAINNET_USDC.issuer}): add it in Varial`);
  if (!fees) problems.push(`facilitator ${facilitator} does not exist on mainnet: send it at least ${FACILITATOR_MIN_XLM} XLM`);
  else if (xlmOf(fees) < FACILITATOR_MIN_XLM) problems.push(`facilitator ${facilitator} holds ${xlmOf(fees)} XLM, needs at least ${FACILITATOR_MIN_XLM} to pay fees`);
  let buyerUsdc: number | undefined;
  if (buyer) {
    const usdc = payer && usdcOf(payer);
    if (!payer) problems.push(`buyer ${buyer} does not exist on mainnet`);
    else if (!usdc) problems.push(`buyer ${buyer} has no USDC trustline`);
    else if (Number(usdc.balance) <= 0) problems.push(`buyer ${buyer} holds no USDC to pay with`);
    else buyerUsdc = Number(usdc.balance);
  }
  return { problems, buyerUsdc };
}

/** The files of the generated app, by path. `.env` holds the secrets and is gitignored. */
export function appFiles(
  name: string,
  price: string,
  accounts: AppAccounts,
  quoteSecret = randomBytes(32).toString("hex"),
  network: AppNetwork = "stellar:testnet",
): Record<string, string> {
  const packageName = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || DEFAULT_DIR;
  const mainnet = network === "stellar:pubnet";
  const where = mainnet ? "Stellar mainnet" : "Stellar testnet";
  return {
    "package.json": `${JSON.stringify(
      {
        name: packageName,
        private: true,
        type: "module",
        scripts: { start: "node --env-file=.env --import tsx server.ts" },
        dependencies: APP_DEPENDENCIES,
      },
      null,
      2,
    )}\n`,
    "server.ts": `// One route priced in ${price.split(" ")[1]}, paid on ${where} with USDC (exact) or XLM and EURC (exact-fx).
// The facilitator that verifies and settles payments runs in the same process, paying fees from its own account.
import express from "express";
import { paymentMiddleware } from "@x402/express";
import { createFacilitator, facilitatorConfig } from "local402-facilitator";
import { local402Server, localRoute } from "local402-server";

const PRICE = "${price}";
const NETWORK = "${network}";

const facilitator = createFacilitator(facilitatorConfig({ ...process.env, PORT: "${FACILITATOR_PORT}" }));
facilitator.app.listen(${FACILITATOR_PORT}, () => {
  const app = express();
  app.use(
    paymentMiddleware(
      { "GET /hello": localRoute(PRICE, { payTo: process.env.PAY_TO!, network: NETWORK, description: "Hello, paid in local currency" }) },
      local402Server("http://localhost:${FACILITATOR_PORT}", NETWORK),
    ),
  );
  app.get("/hello", (_req, res) => res.json({ message: "Paid in local currency on Stellar", price: PRICE }));
  app.listen(${SELLER_PORT}, () => console.log(\`\${PRICE} per call: http://localhost:${SELLER_PORT}/hello\`));
});
`,
    ".env": [
      mainnet
        ? "# Stellar MAINNET: these keys move real funds. Keep this file private and never commit it."
        : "# Stellar testnet only. These accounts were created by create-local402 and hold no real funds.",
      `PAY_TO=${accounts.payTo}`,
      ...(accounts.sellerSecret ? [`SELLER_SECRET=${accounts.sellerSecret}`] : []),
      `FACILITATOR_PRIVATE_KEYS=${accounts.facilitatorSecret}`,
      ...(accounts.buyerSecret ? [`BUYER_SECRET=${accounts.buyerSecret}`] : []),
      `LOCAL402_QUOTE_SECRET=${quoteSecret}`,
      `NETWORK=${network}`,
      // The facilitator settles only for PAY_TO (its mainnet allowlist defaults to it) through this FxPay contract.
      ...(mainnet ? [`FX_CONTRACT=${FXPAY_MAINNET}`] : []),
      "",
    ].join("\n"),
    ".gitignore": "node_modules\n.env\n",
    "README.md": `# ${packageName}

\`GET /hello\` costs ${price}, converted to USDC with the Reflector oracle on every request, on ${where}.

\`\`\`sh
npm start
curl -i http://localhost:${SELLER_PORT}/hello   # 402, with the ${price.split(" ")[1]} quote in extra.local402
\`\`\`

Pay it as a buyer, with USDC, XLM or EURC:

\`\`\`sh
STELLAR_SECRET=<buyer secret> npx local402-client pay http://localhost:${SELLER_PORT}/hello --with XLM --max "${buyerLimit(price)}"
\`\`\`

- \`PAY_TO\` is the seller account that receives the USDC${accounts.sellerSecret ? "; \`SELLER_SECRET\` controls it" : ""}.
- \`FACILITATOR_PRIVATE_KEYS\` pays the network fees of each settlement${mainnet ? ", and only for \`PAY_TO\`" : ""}.
- \`LOCAL402_QUOTE_SECRET\` signs each quote, so a buyer cannot change the price.
${
  mainnet
    ? `
This runs on mainnet: every payment and fee is real. The facilitator keeps its mainnet limits
(a seller allowlist, a minimum amount and a daily fee budget): https://github.com/DiegoPoveda01/local402/blob/main/docs/facilitator.md
`
    : `
Going to mainnet: \`npm create local402 -- --mainnet\` with your own accounts.
https://github.com/DiegoPoveda01/local402/blob/main/docs/integration-guide.md
`
}`,
  };
}

type FetchFn = typeof fetch;

/** Creates and funds `address` with Friendbot, retrying twice: Friendbot is the flakiest part of testnet. */
export async function friendbot(address: string, fetchFn: FetchFn = fetch, waitMs = 3000): Promise<void> {
  let last = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetchFn(`https://friendbot.stellar.org/?addr=${address}`, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) return;
      const body = await response.text();
      if (/already.?exist/i.test(body)) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, waitMs * attempt));
  }
  throw new Error(`Friendbot did not fund ${address} after 3 attempts (${last})`);
}

/** The part of Horizon this needs, so tests can stand in for it. */
export interface Ledger {
  loadAccount(address: string): Promise<ConstructorParameters<typeof TransactionBuilder>[0]>;
  submitTransaction(tx: ReturnType<TransactionBuilder["build"]>): Promise<{ hash: string }>;
}

/**
 * Adds a USDC trustline to `account` and, with `buyUsdc`, buys that much USDC with XLM on the testnet DEX,
 * in one transaction. Returns its hash.
 */
export async function trustUsdc(ledger: Ledger, account: Keypair, buyUsdc?: string): Promise<string> {
  const builder = new TransactionBuilder(await ledger.loadAccount(account.publicKey()), { fee: "1000", networkPassphrase: Networks.TESTNET })
    .setTimeout(60)
    .addOperation(Operation.changeTrust({ asset: TESTNET_USDC }));
  if (buyUsdc) {
    builder.addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(),
        sendMax: "1000",
        destination: account.publicKey(),
        destAsset: TESTNET_USDC,
        destAmount: buyUsdc,
        path: [],
      }),
    );
  }
  const tx = builder.build();
  tx.sign(account);
  return (await ledger.submitTransaction(tx)).hash;
}

export function testnetLedger(): Ledger {
  return new Horizon.Server(HORIZON_TESTNET) as unknown as Ledger;
}

/** USDC to buy so the `exact` payment is covered twice over: the quote moves with the oracle between now and then. */
export function usdcToBuy(quoteUnits: string | bigint): string {
  const units = BigInt(quoteUnits) * 2n + 1_000_000n; // + 0.1 USDC
  const whole = units / 10_000_000n;
  const fraction = (units % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * The buyer's limit: the price plus 5%. The buyer converts it with its own oracle read, a moment after the seller
 * quoted, so a limit equal to the price can refuse the price itself.
 */
export function buyerLimit(price: string): string {
  const { amount, currency } = parseLocalPrice(price);
  const decimals = Math.max(2, amount.split(".")[1]?.length ?? 0);
  return `${(Math.ceil(Number(amount) * 1.05 * 10 ** decimals) / 10 ** decimals).toString()} ${currency}`;
}

export const explorer = (hash: string, network: AppNetwork = "stellar:testnet") =>
  `https://stellar.expert/explorer/${network === "stellar:pubnet" ? "public" : "testnet"}/tx/${hash}`;

/** Runs `fn` and, if it fails, says which step failed, so a red CI run names the culprit (Friendbot, Horizon, the app). */
export async function step<T>(label: string, fn: () => Promise<T>, log: (line: string) => void = console.log): Promise<T> {
  try {
    const value = await fn();
    log(`ok    ${label}`);
    return value;
  } catch (error) {
    log(`FAIL  ${label}`);
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** Waits until `url` answers 402, the sign that the app and its facilitator are up. */
export async function waitFor402(url: string, timeoutMs = 60_000, fetchFn: FetchFn = fetch): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const response = await fetchFn(url);
      if (response.status === 402) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${url} did not answer 402 within ${timeoutMs / 1000}s (last: ${last})`);
}
