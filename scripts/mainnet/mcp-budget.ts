// D2 evidence on mainnet: an MCP client starts local402-mcp on stellar:pubnet with a 160 CLP total budget, pays a
// 50 CLP route three times and is refused the fourth time before anything is signed. The agent is the stellar-cli
// identity named by STELLAR_IDENTITY (default local402-mainnet-agent), so no secret goes through the environment.
//
// npx tsx scripts/mainnet/mcp-budget.ts [https://mainnet.local402.xyz/indicadores]
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const url = process.argv[2] ?? "https://mainnet.local402.xyz/indicadores";
const history = join(mkdtempSync(join(tmpdir(), "local402-mainnet-")), "history.jsonl");

const { STELLAR_PRIVATE_KEY: _ignored, ...inherited } = process.env as Record<string, string>;
const client = new Client({ name: "local402-d2", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "apps/mcp/src/index.ts"],
    env: {
      ...inherited,
      STELLAR_IDENTITY: process.env.STELLAR_IDENTITY ?? "local402-mainnet-agent",
      NETWORK: "stellar:pubnet",
      PAY_WITH: "USDC",
      LIMITS: "100 CLP/payment, 160 CLP/total",
      LOCAL402_HISTORY: history,
    },
  }),
);

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { ok: !result.isError, text: result.content[0]?.text ?? "" };
}

const wallet = JSON.parse((await call("local402_wallet")).text) as { network: string; address: string };
console.log(`agent ${wallet.address} on ${wallet.network}, limits 100 CLP/payment, 160 CLP/total`);

for (let i = 1; i <= 4; i++) {
  const quote = JSON.parse((await call("local402_quote", { url })).text) as { allowed: boolean; price?: string; refusal?: string };
  if (!quote.allowed) {
    console.log(`payment ${i}: refused before signing: ${quote.refusal}`);
    const paid = await call("local402_pay", { url });
    if (paid.ok) throw new Error(`payment ${i} went through past the budget`);
    console.log(`payment ${i}: local402_pay also refused: ${paid.text}`);
    break;
  }
  const paid = await call("local402_pay", { url });
  if (!paid.ok) throw new Error(`payment ${i} failed: ${paid.text}`);
  const receipt = (JSON.parse(paid.text) as { receipt: { transaction: string; explorerUrl: string } }).receipt;
  console.log(`payment ${i}: ${receipt.explorerUrl}`);
}

await client.close();
