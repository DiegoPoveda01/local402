// The alert check: asks a facilitator's /status for its alerts and fails if there is any, or if it does not answer.
// .github/workflows/monitor.yml runs it on a schedule, and GitHub emails the maintainer when a scheduled run fails.
// It imports nothing, so the job needs no install: node scripts/alerts/check.ts [facilitator url]
const url = (process.argv[2] || "https://mainnet.local402.xyz/facilitator").replace(/\/+$/, "");

interface Status {
  network: string;
  checkedAt: string;
  alerts: { name: string; message: string }[];
}

async function read(): Promise<Status> {
  const response = await fetch(`${url}/status`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`answered ${response.status}`);
  const status = (await response.json()) as Status;
  if (!Array.isArray(status.alerts)) throw new Error("answered without a list of alerts");
  return status;
}

const reason = (error: unknown) => (error instanceof Error ? `${error.message}${error.cause ? ` (${error.cause})` : ""}` : String(error));
let status: Status | undefined;
try {
  status = await read().catch(async (error) => {
    // A cold start or a dropped connection can fail one request; a service that is down fails the next one too.
    console.log(`retry  ${url}/status ${reason(error)}`);
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    return read();
  });
} catch (error) {
  console.log(`ALERT  service_down  ${url}/status ${reason(error)}`);
}
for (const { name, message } of status?.alerts ?? []) console.log(`ALERT  ${name}  ${message}`);
if (status && !status.alerts.length) console.log(`ok     ${status.network} at ${status.checkedAt}: no alerts`);
if (!status || status.alerts.length) {
  console.log("What to do for each alert: docs/facilitator-runbook.md#alerts");
  process.exitCode = 1;
}
