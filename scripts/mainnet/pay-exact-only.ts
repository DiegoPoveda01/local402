// A mainnet payment priced in CLP and settled through another x402 facilitator, with no Local402 facilitator and no
// allowlist: a seller in exact-only mode, paid stock exact USDC by the Local402 agent. Spends real funds (cents).
//
// FACILITATOR_API_KEY=... PAY_TO=G... npx tsx scripts/mainnet/pay-exact-only.ts
//
// FACILITATOR_URL defaults to OpenZeppelin's public facilitator; FACILITATOR_API_KEY is the key for it
// (https://channels.openzeppelin.com/gen). PAY_TO is any account with a USDC trustline. The agent is the
// `local402-mainnet-agent` identity from scripts/mainnet/setup.ts. The key is never printed.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { paymentMiddleware } from "@x402/express";
import { Local402Client } from "@local402/client";
import { local402Server, localRoute } from "@local402/server";

const { FACILITATOR_URL = "https://channels.openzeppelin.com/x402", FACILITATOR_API_KEY: apiKey, PAY_TO: payTo } = process.env;
if (!apiKey || !payTo) {
  console.error("Usage: FACILITATOR_API_KEY=... PAY_TO=G... npx tsx scripts/mainnet/pay-exact-only.ts");
  process.exit(1);
}
const network = "stellar:pubnet";

const app = express().use(
  paymentMiddleware(
    { "GET /hello": localRoute("50 CLP", { payTo, network, exactOnly: true, quoteSecret: randomBytes(32).toString("hex"), description: "Exact-only test" }) },
    local402Server(FACILITATOR_URL, network, { apiKey, exactOnly: true }),
  ),
);
app.get("/hello", (_req, res) => {
  res.json({ hello: "paid" });
});
const port = await new Promise<number>((resolve) => {
  const server = app.listen(0, () => resolve((server.address() as AddressInfo).port));
});

const agent = execFileSync("stellar", ["keys", "secret", "local402-mainnet-agent"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const client = new Local402Client({ secret: agent, network, payWith: "USDC", maxPrice: "100 CLP" });
try {
  const paid = await client.pay(`http://localhost:${port}/hello`);
  if ("free" in paid) throw new Error("resource was not paywalled");
  console.log(`${paid.price.local?.amount} ${paid.price.local?.currency} = ${paid.price.amount} USDC units, from ${client.address} to ${payTo}`);
  console.log(paid.explorerUrl);
  process.exit(0);
} catch (error) {
  console.error((error instanceof Error ? error.message : String(error)).split("\n")[0]);
  process.exit(1);
}
