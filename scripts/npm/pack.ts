// Builds the publishable packages into .npm/<package>: compiled JavaScript, type declarations and a package.json
// pointing at them. The workspace keeps importing the TypeScript sources, so development is unchanged.
//
// npx tsx scripts/npm/pack.ts
// then, logged in to npm: npm publish .npm/<package>
//
// The @local402 npm scope belongs to someone else, so packages publish as local402-<name> and the compiled imports
// of @local402/<name> are rewritten to match.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const OUT = resolve(".npm");
// Dependency order: each package compiles against the declarations of the ones before it.
const PACKAGES = ["pricing", "fx", "client", "server", "facilitator", "paywall"];
// The MCP server pays through the compiled client and is the only packed app under apps/. create-local402 keeps its
// own name on npm, so that `npm create local402` finds it.
const PACKED = [...PACKAGES, "mcp", "create"];
const DESCRIPTIONS: Record<string, string> = {
  pricing: "Price x402 routes in local currency (CLP, UF, EUR, BRL…) with the Reflector oracle on Stellar",
  fx: "exact-fx: x402 payments on Stellar where the payer spends XLM or EURC and the seller receives exact USDC",
  client: "x402 client for Stellar that checks local-currency quotes against its own oracle and pays with USDC, XLM or EURC",
  server: "One-line local-currency x402 routes, paid MCP tools and seller receipts (CSV, JSON) on Stellar",
  paywall: "x402 paywall page for Stellar: shows the local price, lets the visitor pay with USDC, XLM or EURC from Varial, and refuses above a maximum before the wallet signs",
  facilitator: "Deployable x402 facilitator for Stellar: settles exact and exact-fx, with a seller allowlist, separate verify and settle limits, health and readiness",
  create: "npm create local402: a paid x402 route priced in your currency on Stellar, installed and paid in one command, on testnet or with --mainnet",
  mcp: "MCP server that lets an AI agent discover, quote and pay x402 APIs priced in local currency on Stellar",
};

const published = (workspaceName: string) => workspaceName.replace(/^@local402\//, "local402-");
// The libraries live in packages/; the MCP server is an app, in apps/.
const workspace = (name: string) => (name === "mcp" ? `apps/${name}` : `packages/${name}`);

rmSync(OUT, { recursive: true, force: true });

for (const name of PACKED) {
  const source = JSON.parse(readFileSync(`${workspace(name)}/package.json`, "utf8"));
  const dir = join(OUT, name);
  const tsconfig = join(OUT, `tsconfig.${name}.json`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    tsconfig,
    JSON.stringify({
      extends: resolve("tsconfig.json"),
      compilerOptions: {
        noEmit: false,
        declaration: true,
        rootDir: resolve(workspace(name), "src"),
        outDir: join(dir, "dist"),
        paths: Object.fromEntries(PACKAGES.map((p) => [`@local402/${p}`, [join(OUT, p, "dist/index.d.ts")]])),
      },
      include: [resolve(workspace(name), "src")],
    }),
  );
  execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", tsconfig], { stdio: "inherit" });
  for (const file of readdirSync(join(dir, "dist"))) {
    const path = join(dir, "dist", file);
    writeFileSync(path, readFileSync(path, "utf8").replace(/(["'])@local402\/([a-z]+)(["'\/])/g, "$1local402-$2$3"));
  }

  // apps/mcp is a bin-only package: no exports map, the bin is the whole surface.
  const exports = Object.fromEntries(
    Object.entries((source.exports ?? {}) as Record<string, string>).map(([key, file]) => {
      const js = file.replace("./src/", "./dist/").replace(/\.ts$/, ".js");
      return [key, { types: js.replace(/\.js$/, ".d.ts"), import: js }];
    }),
  );
  const dependencies = Object.fromEntries(
    Object.entries(source.dependencies as Record<string, string>).map(([dep, range]) => dep.startsWith("@local402/") ? [published(dep), `^${JSON.parse(readFileSync(`packages/${dep.slice(10)}/package.json`, "utf8")).version}`] : [dep, range]),
  );
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: published(source.name),
        version: source.version,
        description: DESCRIPTIONS[name],
        keywords: ["x402", "stellar", "soroban", "payments", "usdc", "oracle", "mcp"],
        license: "MIT",
        repository: { type: "git", url: "git+https://github.com/DiegoPoveda01/local402.git", directory: workspace(name) },
        type: "module",
        exports: Object.keys(exports).length ? exports : undefined,
        types: exports["."]?.types,
        bin: source.bin && Object.fromEntries(Object.entries(source.bin as Record<string, string>).map(([cmd, file]) => [cmd, file.replace("./src/", "dist/").replace(/\.ts$/, ".js")])),
        files: ["dist"],
        engines: { node: ">=20" },
        dependencies,
      },
      null,
      2,
    )}\n`,
  );
  copyFileSync("LICENSE", join(dir, "LICENSE"));
  if (existsSync(`${workspace(name)}/README.md`)) copyFileSync(`${workspace(name)}/README.md`, join(dir, "README.md"));
  console.log(`${published(source.name)}@${source.version} → ${dir}`);
}

// The paywall page loads one self-contained script (dist/browser.js, served from jsDelivr), not the tsc output.
// The Node-only modules the client pulls in (quote signing, settlement channels) are never called in the
// browser, so they resolve to empty stubs.
await build({
  entryPoints: ["packages/paywall/src/browser.ts"],
  outfile: join(OUT, "paywall/dist/browser.js"),
  allowOverwrite: true,
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  minify: true,
  plugins: [
    {
      name: "node-stubs",
      setup(build) {
        build.onResolve({ filter: /^node:(crypto|async_hooks)$/ }, (args) => ({ path: args.path, namespace: "node-stub" }));
        build.onLoad({ filter: /.*/, namespace: "node-stub" }, () => ({
          contents: "export class AsyncLocalStorage {}; export function createHmac() { throw new Error('unavailable in the browser'); }; export function timingSafeEqual() { return false; }",
        }));
      },
    },
  ],
  logLevel: "warning",
});
console.log(`local402-paywall browser bundle → ${join(OUT, "paywall/dist/browser.js")}`);
