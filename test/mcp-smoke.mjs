import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const configDirectory = await mkdtemp(join(tmpdir(), "ae-mcp-smoke-"));
const serverPath = resolve(process.env.AE_MCP_SERVER_PATH ?? "dist/index.js");
const jsxDisabledMode = process.argv.includes("--jsx-disabled");
const child = spawn(process.execPath, [serverPath], {
  cwd: process.cwd(),
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    AE_MCP_CONFIG_DIR: configDirectory,
    AE_MCP_ALLOWED_SCRIPT_DIR: configDirectory,
    ...(jsxDisabledMode ? { AE_MCP_DISABLE_SCRIPT_EXECUTION: "1" } : {})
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
    if (Object.prototype.hasOwnProperty.call(message, "id")) {
      const resolveResponse = waiters.get(message.id);
      if (resolveResponse) {
        waiters.delete(message.id);
        resolveResponse(message);
      } else {
        responses.set(message.id, message);
      }
    }
  }
});
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => { stderr += chunk; });

function request(id, method, params) {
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
    }, 5_000);
    waiters.set(id, (response) => {
      clearTimeout(timer);
      resolveResponse(response);
    });
  });
}

try {
  const initialized = await request(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "after-effects-mcp-smoke-test", version: "0.1.0" }
  });
  assert.equal(initialized.result.serverInfo.name, "after-effects-mcp");

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const tools = await request(2, "tools/list", {});
  const expectedReadTools = [
    "ae_connection_status",
    "ae_get_project_summary",
    "ae_list_compositions",
    "ae_list_layers",
    "ae_list_effects",
    "ae_list_available_effects",
    "ae_get_layer_property_tree"
  ];
  const expectedWriteTools = [
    "ae_add_keyframe",
    "ae_add_camera",
    "ae_add_shape_layer",
    "ae_add_solid_layer",
    "ae_add_text_layer",
    "ae_apply_effect",
    "ae_create_composition",
    "ae_duplicate_composition",
    "ae_duplicate_layer",
    "ae_edit_layers",
    "ae_render_frames",
    "ae_render_movie",
    "ae_save_project_as",
    "ae_save_project_version",
    "ae_set_composition_resolution",
    "ae_remove_effect",
    "ae_remove_expression",
    "ae_remove_layer",
    "ae_remove_layers",
    "ae_set_effect_parameter",
    "ae_set_effect_enabled",
    "ae_set_expression",
    "ae_set_layer_property",
    "ae_set_layer_transform",
    "ae_run_script"
  ];
  if (!jsxDisabledMode) expectedWriteTools.push("ae_run_allowed_script");
  const toolNames = tools.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(toolNames, [...expectedReadTools, ...expectedWriteTools].sort());
  for (const tool of tools.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, expectedReadTools.includes(tool.name));
    assert.equal(tool.annotations.openWorldHint, false);
  }
  for (const name of ["ae_remove_effect", "ae_remove_layer"]) {
    const tool = tools.result.tools.find((candidate) => candidate.name === name);
    assert.equal(tool.annotations.destructiveHint, true);
  }
  const listLayers = tools.result.tools.find((candidate) => candidate.name === "ae_list_layers");
  assert.ok(listLayers.inputSchema.properties.includeLayout);
  const shapeLayer = tools.result.tools.find((candidate) => candidate.name === "ae_add_shape_layer");
  const shapeColorSchema = shapeLayer.inputSchema.properties.fillColor;
  assert.deepEqual(shapeColorSchema.anyOf.map((variant) => variant.prefixItems.length), [3, 4]);
  const propertyTree = tools.result.tools.find((candidate) => candidate.name === "ae_get_layer_property_tree");
  assert.equal(propertyTree.inputSchema.properties.maxNodes.default, 100);
  const removeExpression = tools.result.tools.find((candidate) => candidate.name === "ae_remove_expression");
  assert.ok(removeExpression.inputSchema.properties.expectedLayerName);
  assert.ok(removeExpression.inputSchema.properties.property);
  assert.equal(removeExpression.annotations.idempotentHint, true);
  const runScript = tools.result.tools.find((candidate) => candidate.name === "ae_run_script");
  assert.ok(runScript.inputSchema.properties.expectedCompositionId);
  assert.ok(runScript.inputSchema.properties.steps);
  assert.match(runScript.description, /not arbitrary JSX/);
  assert.match(JSON.stringify(runScript.inputSchema.properties.steps), /nameContains/);
  assert.match(JSON.stringify(runScript.inputSchema.properties.steps), /exactName/);
  const editLayers = tools.result.tools.find((candidate) => candidate.name === "ae_edit_layers");
  const listEffects = tools.result.tools.find((candidate) => candidate.name === "ae_list_effects");
  assert.ok(listEffects.inputSchema.properties.layerIndex);
  assert.equal(listEffects.inputSchema.properties.layerIndices.maxItems, 200);
  assert.ok(listEffects.inputSchema.properties.includeParameters);
  assert.equal(listEffects.annotations.readOnlyHint, true);
  assert.ok(editLayers.inputSchema.properties.expectedCompositionId);
  assert.ok(editLayers.inputSchema.properties.targets);
  assert.ok(editLayers.inputSchema.properties.operations);
  assert.match(editLayers.description, /one Undo step/);
  assert.equal(editLayers.annotations.destructiveHint, true);
  const editOperationSchema = JSON.stringify(editLayers.inputSchema.properties.operations);
  for (const operation of ["applyEffect", "removeEffect", "setEffectEnabled", "setEffectParameter", "setExpression"]) {
    assert.match(editOperationSchema, new RegExp(operation));
  }
  const setResolution = tools.result.tools.find((candidate) => candidate.name === "ae_set_composition_resolution");
  assert.deepEqual(setResolution.inputSchema.properties.resolution.enum, ["Full", "Half", "Third", "Quarter"]);
  assert.ok(setResolution.inputSchema.properties.expectedCompositionId);
  const removeLayers = tools.result.tools.find((candidate) => candidate.name === "ae_remove_layers");
  assert.equal(removeLayers.annotations.destructiveHint, true);
  assert.ok(removeLayers.inputSchema.properties.targets);
  assert.ok(removeLayers.inputSchema.properties.expectedCompositionId);
  assert.equal(propertyTree.annotations.readOnlyHint, true);
  assert.ok(propertyTree.inputSchema.properties.expectedLayerName);
  const allowScript = tools.result.tools.find((candidate) => candidate.name === "ae_run_allowed_script");
  if (!jsxDisabledMode) {
    assert.equal(allowScript.annotations.destructiveHint, true);
    assert.deepEqual(allowScript.inputSchema.required, ["scriptName"]);
    assert.equal(Object.hasOwn(allowScript.inputSchema.properties, "path"), false);
    assert.equal(Object.hasOwn(allowScript.inputSchema.properties, "scriptSource"), false);
  } else {
    assert.equal(allowScript, undefined);
  }
  for (const name of ["ae_remove_effect", "ae_set_effect_enabled"]) {
    const tool = tools.result.tools.find((candidate) => candidate.name === name);
    assert.ok(tool.inputSchema.properties.expectedLayerName);
    assert.ok(tool.inputSchema.properties.expectedEffectMatchName);
  }
  assert.match(initialized.result.instructions, /shared panel-enforced lease/);

  const status = await request(3, "tools/call", {
    name: "ae_connection_status",
    arguments: {}
  });
  const content = JSON.parse(status.result.content[0].text);
  assert.equal(content.companionConnected, false);
  assert.equal(content.serverVersion, initialized.result.serverInfo.version);
  assert.equal(content.panelVersion, null);
  console.log("MCP stdio smoke test passed.");
} finally {
  if (child.exitCode === null) {
    child.kill("SIGTERM");
  }
  await childExited;
  await rm(configDirectory, { recursive: true, force: true });
}

if (!jsxDisabledMode) {
  const optOutCheck = spawnSync(process.execPath, [process.argv[1], "--jsx-disabled"], { encoding: "utf8", env: process.env });
  assert.equal(optOutCheck.status, 0, `Opt-out schema smoke failed. stdout: ${optOutCheck.stdout}\nstderr: ${optOutCheck.stderr}`);
}
