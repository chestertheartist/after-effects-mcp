import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

const child = spawn(process.execPath, [resolve("dist/index.js")], {
  cwd: process.cwd(),
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    AE_MCP_DEBUG: "1",
    AE_MCP_COMMAND_TIMEOUT_MS: process.argv.includes("--write") || process.argv.includes("--call") ? "120000" : "20000"
  }
});
const childExited = once(child, "exit");

let stdoutBuffer = "";
let stderr = "";
const responses = new Map();
const waiters = new Map();

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  stdoutBuffer += chunk;
  const lines = stdoutBuffer.split("\n");
  stdoutBuffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (!Object.prototype.hasOwnProperty.call(message, "id")) continue;
    const resolveResponse = waiters.get(message.id);
    if (resolveResponse) {
      waiters.delete(message.id);
      resolveResponse(message);
    } else {
      responses.set(message.id, message);
    }
  }
});
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => { stderr += chunk; });

function request(id, method, params, timeoutMs = 25_000) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  if (responses.has(id)) {
    const response = responses.get(id);
    responses.delete(id);
    return Promise.resolve(response);
  }
  return new Promise((resolveResponse, rejectResponse) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      rejectResponse(new Error(`Timed out waiting for ${method}. stderr: ${stderr}`));
    }, timeoutMs);
    waiters.set(id, (response) => {
      clearTimeout(timer);
      resolveResponse(response);
    });
  });
}

function toolValue(response) {
  if (response.error) {
    throw new Error(JSON.stringify(response.error));
  }
  if (response.result?.isError) {
    throw new Error(`${response.result.content?.[0]?.text ?? "MCP tool failed."}\nBridge trace:\n${stderr}`);
  }
  return JSON.parse(response.result.content[0].text);
}

function wait(milliseconds) {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));
}

try {
  const initialized = await request(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "after-effects-mcp-live-test", version: "0.2.0" }
  });
  assert.equal(initialized.result.serverInfo.version, "0.8.3");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  let requestId = 2;
  let status;
  const deadline = Date.now() + 15_000;
  do {
    status = toolValue(await request(requestId++, "tools/call", {
      name: "ae_connection_status",
      arguments: {}
    }));
    if (!status.companionConnected) {
      await wait(500);
    }
  } while (!status.companionConnected && Date.now() < deadline);
  assert.equal(status.companionConnected, true, "After Effects companion did not poll this bridge within 15 seconds.");

  const summary = toolValue(await request(requestId++, "tools/call", {
    name: "ae_get_project_summary",
    arguments: {}
  }));
  const compositions = toolValue(await request(requestId++, "tools/call", {
    name: "ae_list_compositions",
    arguments: {}
  }));
  const layers = toolValue(await request(requestId++, "tools/call", {
    name: "ae_list_layers",
    arguments: { limit: 250 }
  }));

  let customCall;
  const callIndex = process.argv.indexOf("--call");
  if (callIndex >= 0) {
    const toolName = process.argv[callIndex + 1];
    const toolArguments = process.argv[callIndex + 2] ? JSON.parse(process.argv[callIndex + 2]) : {};
    if (!toolName) throw new Error("--call requires an MCP tool name.");
    console.log(`Waiting for After Effects confirmation: ${toolName}`);
    customCall = toolValue(await request(requestId++, "tools/call", {
      name: toolName,
      arguments: toolArguments
    }, 130_000));
  }

  let benchmark;
  if (process.argv.includes("--benchmark")) {
    const samples = [];
    for (let i = 0; i < 20; i++) {
      const startedAt = performance.now();
      toolValue(await request(requestId++, "tools/call", {
        name: "ae_get_project_summary",
        arguments: {}
      }, 30_000));
      samples.push(performance.now() - startedAt);
    }
    samples.sort((a, b) => a - b);
    benchmark = {
      tool: "ae_get_project_summary",
      sampleCount: samples.length,
      p50Ms: Math.round(samples[Math.floor((samples.length - 1) * 0.5)]),
      p95Ms: Math.round(samples[Math.floor((samples.length - 1) * 0.95)]),
      samplesMs: samples.map((value) => Math.round(value))
    };
  }

  let writes;
  if (process.argv.includes("--write")) {
    const compositionName = `AE MCP QA ${Date.now()}`;
    console.log(`Waiting for After Effects confirmation: create ${compositionName}`);
    const createdComposition = toolValue(await request(requestId++, "tools/call", {
      name: "ae_create_composition",
      arguments: {
        name: compositionName,
        width: 640,
        height: 360,
        duration: 2,
        frameRate: 24,
        pixelAspect: 1,
        backgroundColor: [0.1, 0.1, 0.1]
      }
    }, 130_000));

    console.log(`Waiting for After Effects confirmation: add text layer to ${compositionName}`);
    const addedTextLayer = toolValue(await request(requestId++, "tools/call", {
      name: "ae_add_text_layer",
      arguments: {
        compositionName,
        text: "After Effects MCP QA",
        layerName: "MCP QA Text",
        position: [320, 180]
      }
    }, 130_000));

    console.log(`Waiting for After Effects confirmation: set transform on ${compositionName}`);
    const changedTransform = toolValue(await request(requestId++, "tools/call", {
      name: "ae_set_layer_transform",
      arguments: {
        compositionName,
        layerIndex: addedTextLayer.layerIndex,
        rotation: 5,
        opacity: 90
      }
    }, 130_000));

    console.log(`Waiting for After Effects confirmation: add keyframe to ${compositionName}`);
    const addedKeyframe = toolValue(await request(requestId++, "tools/call", {
      name: "ae_add_keyframe",
      arguments: {
        compositionName,
        layerIndex: addedTextLayer.layerIndex,
        property: "opacity",
        time: 1,
        value: 50
      }
    }, 130_000));
    writes = { compositionName, createdComposition, addedTextLayer, changedTransform, addedKeyframe };
  }

  console.log(JSON.stringify({ status, summary, compositions, layers, benchmark, customCall, writes }, null, 2));
  console.log(writes ? "Live After Effects MCP write test passed." : "Live After Effects MCP read test passed.");
} finally {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
  }
  await childExited;
}
