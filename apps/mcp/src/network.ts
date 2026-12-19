import { homedir } from "node:os";
import { join } from "node:path";
import type { Network } from "@x402/core/types";
import { FXPAY_MAINNET } from "@local402/client";

export interface NetworkConfig {
  network: Network;
  mainnet: boolean;
  fxContract?: string;
  horizonUrl: string;
  facilitatorUrl: string;
  /** One history per wallet and network, so testnet spending never counts against a mainnet limit. */
  historyFile: string;
}

/**
 * Where the agent pays. Testnet unless mainnet is asked for by its exact name: a typo must not move real money.
 * An explicit FACILITATOR_URL keeps local overrides working; a stranger with no config gets the hosted
 * facilitator for the network they selected.
 */
export function networkConfig(
  env: { NETWORK?: string; FX_CONTRACT?: string; HORIZON_URL?: string; FACILITATOR_URL?: string; LOCAL402_HISTORY?: string },
  address: string,
  home = homedir(),
): NetworkConfig {
  const network = (env.NETWORK || "stellar:testnet") as Network;
  if (network !== "stellar:testnet" && network !== "stellar:pubnet") {
    throw new Error(`NETWORK must be stellar:testnet (the default) or stellar:pubnet, not "${env.NETWORK}"`);
  }
  const mainnet = network === "stellar:pubnet";
  return {
    network,
    mainnet,
    fxContract: env.FX_CONTRACT || (mainnet ? FXPAY_MAINNET : undefined),
    horizonUrl: env.HORIZON_URL || (mainnet ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org"),
    facilitatorUrl: env.FACILITATOR_URL || (mainnet ? "https://local402-mainnet.vercel.app/facilitator" : "https://local402.vercel.app/facilitator"),
    historyFile: env.LOCAL402_HISTORY || join(home, ".local402", `history-${mainnet ? "pubnet" : "testnet"}-${address}.jsonl`),
  };
}
