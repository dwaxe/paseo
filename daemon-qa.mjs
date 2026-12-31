import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repoModule = (path) => import(pathToFileURL(resolve("node_modules", path)).href);
const { Client } = await repoModule("@modelcontextprotocol/sdk/dist/esm/client/index.js");
const { StreamableHTTPClientTransport } = await repoModule(
  "@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js",
);
const { Agent } = await repoModule("undici/index.js");

const lease = createServer();
await new Promise((ready) => lease.listen(0, "127.0.0.1", ready));
const { port } = lease.address();
await new Promise((closed) => lease.close(closed));
assert(port !== 6767 && port !== 6768);
const endpoint = `127.0.0.1:${port}`;
const resume = process.argv[2];
const home = resume ?? await mkdtemp(join(tmpdir(), "paseo-schedule-qa-"));
assert(home.startsWith(join(tmpdir(), "paseo-schedule-qa-")));
const records = resume
  ? await Promise.all((await readdir(join(home, "schedules"))).filter((file) => file.endsWith(".json")).map(async (file) =>
      JSON.parse(await readFile(join(home, "schedules", file), "utf8"))))
  : [];
const reports = join(home, "daily-reports");
const other = join(home, "monthly-reports");
if (!resume) await Promise.all([mkdir(reports), mkdir(other)]);
const env = {
  ...process.env,
  PASEO_HOME: home,
  PASEO_LISTEN: endpoint,
  PASEO_RELAY_ENABLED: "0",
  PASEO_DICTATION_ENABLED: "0",
  PASEO_VOICE_MODE_ENABLED: "0",
  PASEO_DICTATION_STT_PROVIDER: "openai",
  PASEO_VOICE_TURN_DETECTION_PROVIDER: "openai",
  PASEO_VOICE_STT_PROVIDER: "openai",
  PASEO_VOICE_TTS_PROVIDER: "openai",
  PASEO_NODE_ENV: "development",
  NODE_ENV: "development",
};
const supervisor = spawn(process.execPath, ["packages/server/dist/scripts/supervisor-entrypoint.js"], {
  env,
  stdio: "ignore",
});
console.log(`PASEO_HOME=${home} PASEO_LISTEN=${endpoint} NODE_ENV=development node packages/server/dist/scripts/supervisor-entrypoint.js`);

const cli = async (args, { show = true, remote = false } = {}) => {
  const command = [...args, ...(remote ? ["--host", endpoint] : ["--home", home]), "--json"];
  if (show) console.log("$ paseo", command.map((arg) => JSON.stringify(arg)).join(" "));
  const {stdout} = await run(resolve("packages/cli/bin/paseo"), command, { env, timeout: 45_000 });
  const value = JSON.parse(stdout);
  if (show) console.log(JSON.stringify(value));
  return value;
};
async function waitFor(callback, match, label) {
  const until = Date.now() + 150_000;
  while (Date.now() < until) {
    let value;
    try { value = await callback(); } catch { /* The daemon can be between workers. */ }
    if (value !== undefined && match(value)) return value;
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
const status = () => cli(["status"], { show: false });

let mcpClient;
let dispatcher;
async function connectMcp() {
  await mcpClient?.close();
  await dispatcher?.close();
  const { ownerEndpoint } = JSON.parse(await readFile(join(home, "paseo.pid"), "utf8"));
  dispatcher = new Agent({ socketPath: ownerEndpoint });
  mcpClient = new Client({ name: "schedule-qa", version: "1.0.0" });
  await mcpClient.connect(new StreamableHTTPClientTransport(
    new URL(`http://${endpoint}/_internal/mcp/agents`),
    { requestInit: { dispatcher } },
  ));
}
async function mcp(name, args, show = true) {
  if (show) console.log("MCP", name, JSON.stringify(args));
  const reply = await mcpClient.callTool({ name, arguments: args });
  assert(!reply.isError && reply.structuredContent, JSON.stringify(reply));
  if (show) {
    const { id, target, status, runs } = reply.structuredContent;
    console.log(JSON.stringify({ id, target, status, runs: runs?.map(runEvidence) }));
  }
  return reply.structuredContent;
}

function runEvidence(run) {
  const { id, status, agentId, borrowedWorkspaceId, workspaceId, archiveOnFinish, error } = run;
  return { id, status, agentId, borrowedWorkspaceId, workspaceId, archiveOnFinish, error };
}

async function verifyRecovery(interruptedId, interruptedAgentId, workspaceId, otherWorkspaceId, timedId) {
  const recovered = await mcp("inspect_schedule", { id: interruptedId });
  assert.equal(recovered.runs[0].status, "failed");
  assert.equal(recovered.runs[0].borrowedWorkspaceId, workspaceId);
  assert.equal(recovered.runs[0].archiveOnFinish, true);
  const archiveStatus = await mcp("get_agent_status", { agentId: interruptedAgentId }, false);
  assert(archiveStatus.snapshot.archivedAt);
  console.log("Interrupted agent", JSON.stringify({ id: archiveStatus.snapshot.id, archivedAt: archiveStatus.snapshot.archivedAt }));
  const activeAfter = await cli(["workspace", "ls"]);
  assert.deepEqual(activeAfter.map(({ workspaceId }) => workspaceId).sort(), [workspaceId, otherWorkspaceId].sort());

  await cli(["workspace", "archive", workspaceId]);
  await cli(["schedule", "run-once", timedId]);
  const ended = await mcp("inspect_schedule", { id: timedId });
  assert.equal(ended.status, "completed");
  assert.equal(ended.runs.at(-1).status, "failed");
  const activeLast = await cli(["workspace", "ls"]);
  assert.deepEqual(activeLast.map(({ workspaceId }) => workspaceId), [otherWorkspaceId]);
  console.log("PASS");
}

try {
  const initial = await waitFor(status, (value) => Number.isInteger(value.workerPid), "the isolated worker");
  assert.equal(initial.pid, supervisor.pid);
  console.log(JSON.stringify({ supervisor: initial.pid, worker: initial.workerPid }));
  await connectMcp();
  if (resume) {
    const interrupted = records.find(({name}) => name === "Interrupted report");
    const timed = records.find(({name}) => name === "Daily report");
    const fromMcp = records.find(({name}) => name === "Report from MCP");
    const previousRun = interrupted.runs[0];
    assert.equal(previousRun.status, "running");
    const active = await cli(["workspace", "ls"]);
    const otherWorkspace = active.find(({cwd}) => cwd === interrupted.target.config.cwd);
    assert(fromMcp && otherWorkspace);
    await verifyRecovery(interrupted.id, previousRun.agentId, previousRun.borrowedWorkspaceId, otherWorkspace.workspaceId, timed.id);
  } else {
  const first = await cli(["workspace", "create", "--isolation", "local", "--path", reports, "--title", "Daily reports"]);
  const second = await cli(["workspace", "create", "--isolation", "local", "--path", other, "--title", "Monthly reports"]);
  const workspaceId = first.workspaceId;
  const cron = "0 0 1 1 *";
  const timed = await cli([
    "schedule", "create", "Write a daily report.", "--name", "Daily report",
    "--workspace", workspaceId, "--provider", "mock/ten-second-stream", "--cron", cron, "--run-now",
  ], { remote: true });
  const inspect = (id) => mcp("inspect_schedule", { id }, false);
  await waitFor(() => inspect(timed.id), (schedule) => schedule.runs[0]?.status === "succeeded", "timed run");
  await cli(["schedule", "run-once", timed.id]);
  const two = await mcp("inspect_schedule", { id: timed.id });
  assert.equal(two.runs.length, 2);
  assert.equal(new Set(two.runs.map((run) => run.agentId)).size, 2);
  for (const run of two.runs) {
    assert.equal(run.status, "succeeded");
    assert.equal(run.borrowedWorkspaceId, workspaceId);
    assert.equal(run.workspaceId, undefined);
    assert.equal(run.archiveOnFinish, false);
  }
  const activeBefore = await cli(["workspace", "ls"]);
  assert.equal(activeBefore.filter((workspace) => workspace.workspaceId === workspaceId).length, 1);
  await cli(["schedule", "inspect", timed.id]);

  const tools = await mcpClient.listTools();
  const create = tools.tools.find(({ name }) => name === "create_schedule");
  assert(create.inputSchema.properties.workspaceId);
  console.log("MCP create_schedule workspaceId schema", JSON.stringify(create.inputSchema.properties.workspaceId));
  const fromMcp = await mcp("create_schedule", {
    prompt: "Create a recurring report.", name: "Report from MCP", cron, provider: "mock", workspaceId,
  });
  assert.equal(fromMcp.target.config.cwd, reports);
  const rebound = await mcp("update_schedule", { id: fromMcp.id, workspaceId: second.workspaceId });
  assert.equal(rebound.target.config.cwd, other);
  const cleared = await mcp("update_schedule", { id: fromMcp.id, workspaceId: null, cwd: reports });
  assert.equal(cleared.target.config.workspaceId, undefined);

  const interrupted = await cli([
    "schedule", "create", "Start a long report.", "--name", "Interrupted report",
    "--workspace", workspaceId, "--provider", "mock/five-minute-stream", "--cron", cron,
    "--run-now", "--archive-on-finish",
  ]);
  const inflight = await waitFor(() => inspect(interrupted.id), (schedule) => schedule.runs[0]?.status === "running" && schedule.runs[0]?.agentId, "running schedule agent");
  console.log("Before restart", JSON.stringify(runEvidence(inflight.runs[0])));
  await cli(["schedule", "update", interrupted.id, "--no-workspace", "--cwd", other, "--no-archive-on-finish"]);
  const { workerPid, pid } = await status();
  assert.equal(pid, supervisor.pid);
  const worker = await readFile(`/proc/${workerPid}/status`, "utf8");
  assert.equal(Number(worker.match(/^PPid:\s*(\d+)/m)?.[1]), supervisor.pid);
  console.log(`$ kill -KILL ${workerPid}`);
  process.kill(workerPid, "SIGKILL");
  const restarted = await waitFor(status, (value) => Number.isInteger(value.workerPid) && value.workerPid !== workerPid, "replacement worker");
  console.log(JSON.stringify({ supervisor: restarted.pid, previousWorker: workerPid, worker: restarted.workerPid }));
  await connectMcp();
  await verifyRecovery(interrupted.id, inflight.runs[0].agentId, workspaceId, second.workspaceId, timed.id);
  }
} finally {
  await mcpClient?.close().catch(() => undefined);
  await dispatcher?.destroy();
  await cli(["daemon", "stop", "--force"], { show: false }).catch(() => supervisor.kill());
}
