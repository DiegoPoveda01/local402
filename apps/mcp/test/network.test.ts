import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FXPAY_MAINNET } from "@local402/client";
import { networkConfig } from "../src/network.js";
import { DEFAULT_LIMITS, parseLimits } from "../src/limits.js";

const address = "GAGENT";

describe("networkConfig", () => {
  it("is testnet with no NETWORK, or an empty one", () => {
    for (const env of [{}, { NETWORK: "" }]) {
      const config = networkConfig(env, address, "/home/a");
      expect(config).toMatchObject({ network: "stellar:testnet", mainnet: false, fxContract: undefined });
      expect(config.horizonUrl).toBe("https://horizon-testnet.stellar.org");
      expect(config.facilitatorUrl).toBe("https://local402.vercel.app/facilitator");
    }
  });

  it("goes to mainnet only on the exact name stellar:pubnet", () => {
    for (const near of ["mainnet", "pubnet", "public", "Stellar:pubnet", "stellar:pubnet ", "stellar:mainnet"]) {
      expect(() => networkConfig({ NETWORK: near }, address)).toThrow(/NETWORK must be stellar:testnet \(the default\) or stellar:pubnet/);
    }
  });

  it("on mainnet uses mainnet Horizon, the mainnet facilitator and Local402's FxPay contract", () => {
    expect(networkConfig({ NETWORK: "stellar:pubnet" }, address, "/home/a")).toEqual({
      network: "stellar:pubnet",
      mainnet: true,
      fxContract: FXPAY_MAINNET,
      horizonUrl: "https://horizon.stellar.org",
      facilitatorUrl: "https://local402-mainnet.vercel.app/facilitator",
      historyFile: join("/home/a", ".local402", `history-pubnet-${address}.jsonl`),
    });
  });

  it("keeps a separate history per network, so testnet spending never counts against a mainnet limit", () => {
    const testnet = networkConfig({}, address, "/home/a").historyFile;
    const mainnet = networkConfig({ NETWORK: "stellar:pubnet" }, address, "/home/a").historyFile;
    expect(testnet).not.toBe(mainnet);
    expect(testnet).toContain("history-testnet-GAGENT");
  });

  it("lets every default be overridden explicitly", () => {
    const env = { NETWORK: "stellar:pubnet", FX_CONTRACT: "CFX", HORIZON_URL: "https://h", FACILITATOR_URL: "https://f", LOCAL402_HISTORY: "/tmp/h.jsonl" };
    expect(networkConfig(env, address)).toMatchObject({ fxContract: "CFX", horizonUrl: "https://h", facilitatorUrl: "https://f", historyFile: "/tmp/h.jsonl" });
  });

  it("keeps the same low spending limits on mainnet as on testnet when none are set", () => {
    expect(parseLimits({})).toEqual(DEFAULT_LIMITS);
    expect(DEFAULT_LIMITS).toEqual({ payment: "500 CLP", day: "2000 CLP", total: "5000 CLP" });
  });
});
