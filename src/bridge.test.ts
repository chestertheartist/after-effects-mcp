import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AeBridge } from "./bridge.js";

interface TestConfig {
  instanceId: string;
  port: number;
  token: string;
}

async function readConfigs(directory: string): Promise<TestConfig[]> {
  const connectionsDirectory = join(directory, "connections");
  const files = await readdir(connectionsDirectory);
  return Promise.all(files.filter((file) => file.endsWith(".json")).map(async (file) =>
    JSON.parse(await readFile(join(connectionsDirectory, file), "utf8")) as TestConfig
  ));
}

test("dispatches a queued command only to an authenticated companion", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "ae-mcp-test-"));
  const bridge = new AeBridge({ configDirectory: directory, commandTimeoutMs: 2_000 });
  await bridge.start();
  context.after(async () => {
    await bridge.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const [config] = await readConfigs(directory);
  const command = bridge.dispatch({ name: "get_project_summary", args: {} });
  const endpoint = `http://127.0.0.1:${config.port}`;

  const unauthorized = await fetch(`${endpoint}/v1/commands/next`);
  assert.equal(unauthorized.status, 401);

  const headers = { "X-AE-MCP-Token": config.token };
  const next = await fetch(`${endpoint}/v1/commands/next`, { headers });
  assert.equal(next.status, 200);
  const payload = await next.json() as { id: string; name: string };
  assert.equal(payload.name, "get_project_summary");

  const posted = await fetch(`${endpoint}/v1/commands/${payload.id}/result`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ok: true, result: { projectName: "Demo" } })
  });
  assert.equal(posted.status, 200);
  assert.deepEqual(await command, { projectName: "Demo" });
});

test("registers multiple MCP bridge processes without overwriting each other", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "ae-mcp-multi-test-"));
  const first = new AeBridge({ configDirectory: directory, commandTimeoutMs: 2_000 });
  const second = new AeBridge({ configDirectory: directory, commandTimeoutMs: 2_000 });
  await first.start();
  await second.start();
  context.after(async () => {
    await Promise.all([first.stop(), second.stop()]);
    await rm(directory, { recursive: true, force: true });
  });

  const configs = await readConfigs(directory);
  assert.equal(configs.length, 2);
  assert.equal(new Set(configs.map((config) => config.instanceId)).size, 2);

  const firstStatus = first.status();
  const firstConfig = configs.find((config) => config.instanceId === firstStatus.instanceId);
  assert.ok(firstConfig);

  const pending = first.dispatch({ name: "list_compositions", args: {} });
  const endpoint = `http://127.0.0.1:${firstConfig.port}`;
  const headers = { "X-AE-MCP-Token": firstConfig.token };
  const claimed = await fetch(`${endpoint}/v1/commands/next`, { headers });
  assert.equal(claimed.status, 200);
  const payload = await claimed.json() as { id: string };

  const duplicatePoll = await fetch(`${endpoint}/v1/commands/next`, { headers });
  assert.equal(duplicatePoll.status, 204, "a claimed command must not execute twice");

  const posted = await fetch(`${endpoint}/v1/commands/${payload.id}/result`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ok: true, result: { compositions: [] } })
  });
  assert.equal(posted.status, 200);
  assert.deepEqual(await pending, { compositions: [] });
});

test("rejects a competing write immediately while another registration holds the process lease", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "ae-mcp-write-lease-test-"));
  const first = new AeBridge({ configDirectory: directory, commandTimeoutMs: 2_000 });
  const second = new AeBridge({ configDirectory: directory, commandTimeoutMs: 2_000 });
  await first.start();
  await second.start();
  context.after(async () => {
    await Promise.all([first.stop(), second.stop()]);
    await rm(directory, { recursive: true, force: true });
  });

  const pending = first.dispatchWrite({ name: "set_layer_transform", args: {} }).catch((error: unknown) => error);
  const lockPath = join(directory, "connections", "write-lease.lock");
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await stat(lockPath);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  await assert.rejects(
    second.dispatchWrite({ name: "set_layer_transform", args: {} }),
    /BUSY: another After Effects MCP registration holds the write lease\./
  );

  await first.stop();
  const result = await pending;
  assert.ok(result instanceof Error);
  assert.match(result.message, /bridge stopped before the command ran/);
});
