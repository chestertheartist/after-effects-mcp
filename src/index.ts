#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import * as z from "zod/v4";
import { AeBridge, type AeCommand } from "./bridge.js";
import { findBlockingDialogCall } from "./script-safety.js";

const SERVER_VERSION = "0.8.3";
const MAX_ALLOWED_JSX_BYTES = 100_000;
const DEFAULT_ALLOWED_SCRIPT_SUBDIRECTORY = "After Effects MCP Scripts";
const bridge = new AeBridge();
await bridge.start();

const boundedNumber = z.number().min(-1_000_000).max(1_000_000);
const vectorValue = z.union([
  z.tuple([boundedNumber, boundedNumber]),
  z.tuple([boundedNumber, boundedNumber, boundedNumber])
]);
const rgbColor = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]);
const rgbaColor = z.union([
  rgbColor,
  z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)])
]);

function createServer(): McpServer {
  const server = new McpServer(
    { name: "after-effects-mcp", version: SERVER_VERSION },
    {
      instructions: [
        "This server controls a locally paired After Effects companion panel.",
        "Start with ae_connection_status, then use read-only inspection tools.",
        "Write tools operate directly through a constrained allowlist. Most writes require a saved project; ae_set_layer_transform also works in an untitled project and remains session-only until the user saves.",
        "Writes acquire a shared panel-enforced lease; a competing client receives a busy error.",
        "Use exact composition names and inspect layer indices immediately before changing them.",
        "Layer/effect removal is destructive but undoable; removal tools require an expected name or match name to guard against stale indices.",
        "Expression removal requires the exact layer name and property path, and clears the entire expression in one Undo step.",
        "ae_run_script accepts bounded typed text, solid, shape, and name-filtered layer edit steps for one exact composition id; it does not execute arbitrary JSX, and the whole batch is one Undo step.",
        "ae_edit_layers batches guarded effect operations and expression writes across exact layer index/name pairs in one composition and one Undo step. Prefer it to repeated single-layer effect or expression calls.",
        "ae_run_allowed_script is available by default for named JSX files in <current saved AE project folder>/After Effects MCP Scripts. Set AE_MCP_DISABLE_SCRIPT_EXECUTION=1 to hide it; AE_MCP_ALLOWED_SCRIPT_DIR may be absolute or project-relative. Scripts run without an extra panel confirmation and have full After Effects scripting privileges. Direct alert, confirm, prompt, and Window dialog calls are rejected before dispatch to prevent common modal polling stalls.",
        "For ae_render_frames, only treat a result with complete=true and completedFrameCount equal to expectedFrameCount as review-ready; incomplete results identify the missing frames.",
        "Never assume an unsaved project can be safely changed; only ae_set_layer_transform supports unsaved projects.",
        "Prefer ae_run_script for typed creation and layer edits, and ae_edit_layers for bulk effect and expression changes. Use single-layer tools for one-off edits."
      ].join(" ")
    }
  );

  server.registerTool(
    "ae_connection_status",
    {
      title: "After Effects connection status",
      description: "Check whether the paired After Effects companion panel has polled the local bridge recently.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async () => asResult({ ...bridge.status(), serverVersion: SERVER_VERSION })
  );

  server.registerTool(
    "ae_get_project_summary",
    {
      title: "Get After Effects project summary",
      description: "Return safe metadata about the open After Effects project, its items, and its active composition.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async () => dispatch({ name: "get_project_summary", args: {} })
  );

  server.registerTool(
    "ae_list_compositions",
    {
      title: "List After Effects compositions",
      description: "List compositions in the open project, including dimensions, duration, frame rate, and layer counts.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async () => dispatch({ name: "list_compositions", args: {} })
  );

  server.registerTool(
    "ae_list_layers",
    {
      title: "List layers in a composition",
      description: "List layers from the active composition, or from a composition selected by its exact name.",
      inputSchema: z.object({
        compositionName: z.string().min(1).optional().describe("Exact composition name. Omit to inspect the active composition."),
        limit: z.number().int().min(1).max(250).default(100).describe("Maximum number of layers to return."),
        includeLayout: z.boolean().default(true).describe("Include supported position, dimensions, and shape fill colors for each layer.")
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async ({ compositionName, limit, includeLayout }) => dispatch({
      name: "list_layers",
      args: { compositionName, limit, includeLayout }
    })
  );

  server.registerTool("ae_get_layer_property_tree", {
    title: "Inspect After Effects layer property tree",
    description: "List discoverable property paths and supported values on one exact layer. Use returned path segments with ae_set_layer_property.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      layerIndex: z.number().int().min(1).max(100_000),
      expectedLayerName: z.string().min(1).max(200),
      maxDepth: z.number().int().min(1).max(10).default(6),
      maxNodes: z.number().int().min(1).max(200).default(100)
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }, async (args) => dispatch({ name: "list_layer_property_tree", args }));

  server.registerTool(
    "ae_create_composition",
    {
      title: "Create After Effects composition",
      description: "Create one composition directly in the saved project.",
      inputSchema: z.object({
        name: z.string().min(1).max(200).describe("New composition name."),
        width: z.number().int().min(4).max(30_000).describe("Composition width in pixels."),
        height: z.number().int().min(4).max(30_000).describe("Composition height in pixels."),
        duration: z.number().min(0.01).max(10_800).describe("Duration in seconds."),
        frameRate: z.number().min(1).max(120).describe("Frames per second."),
        pixelAspect: z.number().min(0.1).max(10).default(1).describe("Pixel aspect ratio."),
        backgroundColor: z.tuple([
          z.number().min(0).max(1),
          z.number().min(0).max(1),
          z.number().min(0).max(1)
        ]).optional().describe("Optional RGB background color using values from 0 to 1.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (args) => dispatchWrite({ name: "create_composition", args })
  );

  server.registerTool("ae_set_composition_resolution", {
    title: "Set After Effects composition resolution",
    description: "Set an exact composition's preview sampling resolution to Full, Half, Third, or Quarter. This preserves composition width and height and uses one Undo step.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      expectedCompositionId: z.number().int().positive(),
      resolution: z.enum(["Full", "Half", "Third", "Quarter"])
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "set_composition_resolution", args }));

  server.registerTool(
    "ae_add_text_layer",
    {
      title: "Add After Effects text layer",
      description: "Add one text layer directly to an exact composition.",
      inputSchema: z.object({
        compositionName: z.string().min(1).max(200).describe("Exact target composition name."),
        text: z.string().min(1).max(10_000).describe("Text content to place in the layer."),
        layerName: z.string().min(1).max(200).optional().describe("Optional layer name."),
        position: vectorValue.optional().describe("Optional 2D or 3D position, matching the created layer's dimensions.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (args) => dispatchWrite({ name: "add_text_layer", args })
  );

  server.registerTool("ae_add_solid_layer", {
    title: "Add After Effects solid layer",
    description: "Add one solid with explicit size, RGB fill, opacity, and position to an exact composition.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      layerName: z.string().min(1).max(200).optional(),
      width: z.number().int().min(1).max(30_000), height: z.number().int().min(1).max(30_000),
      color: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]).default([0, 0, 0]),
      opacity: z.number().min(0).max(100).default(100),
      position: vectorValue.optional(), startTime: z.number().min(0).max(10_800).default(0),
      duration: z.number().min(0.01).max(10_800).optional(), anchorPoint: vectorValue.optional(), threeD: z.boolean().default(false)
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "add_solid_layer", args }));

  server.registerTool("ae_add_shape_layer", {
    title: "Add After Effects shape layer",
    description: "Add one filled rectangle or ellipse with RGB or RGBA fill (alpha defaults to 1), size, and position.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200), shape: z.enum(["rect", "ellipse", "path"]),
      layerName: z.string().min(1).max(200).optional(), size: z.tuple([z.number().min(1).max(30_000), z.number().min(1).max(30_000)]),
      roundness: z.number().min(0).max(15_000).optional(),
      fillColor: rgbaColor,
      fillOpacity: z.number().min(0).max(100).default(100),
      strokeColor: rgbaColor.optional(),
      strokeWidth: z.number().min(0).max(1000).optional(), position: vectorValue.optional(),
      rotation: boundedNumber.optional(), startTime: z.number().min(0).max(10_800).default(0),
      duration: z.number().min(0.01).max(10_800).optional(), threeD: z.boolean().default(false)
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ shape, size, fillColor, ...args }) => dispatchWrite({ name: "add_shape_layer", args: { ...args, shapeType: shape, width: size[0], height: size[1], color: fillColor } }));

  const scriptTextStep = z.object({
    type: z.literal("text"), text: z.string().min(1).max(10_000),
    layerName: z.string().min(1).max(200).optional(), position: vectorValue.optional(),
    threeD: z.boolean().default(false)
  });
  const scriptSolidStep = z.object({
    type: z.literal("solid"), layerName: z.string().min(1).max(200).optional(),
    size: z.tuple([z.number().int().min(1).max(30_000), z.number().int().min(1).max(30_000)]),
    color: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]).default([0, 0, 0]),
    opacity: z.number().min(0).max(100).default(100), position: vectorValue.optional(),
    anchorPoint: vectorValue.optional(), startTime: z.number().min(0).max(10_800).default(0),
    duration: z.number().min(0.01).max(10_800).optional(), threeD: z.boolean().default(false)
  });
  const scriptShapeStep = z.object({
    type: z.literal("shape"), shape: z.enum(["rect", "ellipse", "path"]),
    layerName: z.string().min(1).max(200).optional(),
    size: z.tuple([z.number().min(1).max(30_000), z.number().min(1).max(30_000)]),
    roundness: z.number().min(0).max(15_000).optional(),
    fillColor: rgbaColor,
    fillOpacity: z.number().min(0).max(100).default(100),
    strokeColor: rgbaColor.optional(),
    strokeWidth: z.number().min(0).max(1000).optional(), position: vectorValue.optional(),
    rotation: boundedNumber.optional(), startTime: z.number().min(0).max(10_800).default(0),
    duration: z.number().min(0.01).max(10_800).optional(), threeD: z.boolean().default(false)
  });
  const scriptEditLayersStep = z.object({
    type: z.literal("editLayers"),
    nameContains: z.string().min(1).max(200).optional(),
    exactName: z.string().min(1).max(200).optional(),
    expectedMatchCount: z.number().int().min(1).max(500),
    shapeRoundness: z.number().min(0).max(15_000).optional(),
    fillColor: rgbaColor.optional(),
    position: vectorValue.optional(),
    opacity: z.number().min(0).max(100).optional()
  }).refine((step) => Boolean(step.nameContains) !== Boolean(step.exactName), {
    message: "Specify exactly one layer selector: nameContains or exactName."
  });
  server.registerTool("ae_run_script", {
    title: "Run After Effects creation batch",
    description: "Run up to 50 bounded creation or layer-edit steps in one exact composition. Existing layers can be selected by nameContains or exactName, with an expectedMatchCount guard. Fill colors accept RGB or RGBA; alpha defaults to 1. This is a structured plan, not arbitrary JSX. The entire batch is one After Effects Undo step.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      expectedCompositionId: z.number().int().positive(),
      steps: z.array(z.discriminatedUnion("type", [scriptTextStep, scriptSolidStep, scriptShapeStep, scriptEditLayersStep])).min(1).max(50)
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "run_script", args }));

  const effectBatchValue = z.union([z.boolean(), boundedNumber, z.array(boundedNumber).min(2).max(4)]);
  const effectBatchPath = z.array(z.union([z.string().min(1).max(200), z.number().int().min(1).max(1000)])).min(1).max(8);
  const effectBatchOperation = z.discriminatedUnion("type", [
    z.object({
      type: z.literal("applyEffect"),
      effectMatchName: z.string().min(1).max(200),
      parameters: z.record(z.string(), effectBatchValue).optional()
    }),
    z.object({
      type: z.literal("removeEffect"),
      effectMatchName: z.string().min(1).max(200),
      expectedCountPerLayer: z.number().int().min(1).max(32).default(1)
    }),
    z.object({
      type: z.literal("setEffectEnabled"),
      effectMatchName: z.string().min(1).max(200),
      expectedCountPerLayer: z.number().int().min(1).max(32).default(1),
      enabled: z.boolean()
    }),
    z.object({
      type: z.literal("setEffectParameter"),
      effectMatchName: z.string().min(1).max(200),
      propertyPath: effectBatchPath,
      value: effectBatchValue
    }),
    z.object({
      type: z.literal("setExpression"),
      property: z.string().min(1).max(500).describe("Slash-delimited property path. For an effect applied earlier in this batch, use ADBE Effect Parade/<exact effect match name>/<parameter name or match name>."),
      expression: z.string().max(4000)
    })
  ]);
  server.registerTool("ae_edit_layers", {
    title: "Batch edit After Effects layers",
    description: "Apply, remove, or enable effects, set effect parameters, and set expressions across exact guarded layer targets in one composition. Operations run in the supplied order and the whole batch is one Undo step. Prefer this over repeated single-layer calls. This is typed editing, not arbitrary JSX.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      expectedCompositionId: z.number().int().positive(),
      targets: z.array(z.object({
        layerIndex: z.number().int().min(1).max(100_000),
        expectedLayerName: z.string().min(1).max(200)
      })).min(1).max(200),
      operations: z.array(effectBatchOperation).min(1).max(50)
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "edit_layers", args }));

  server.registerTool("ae_remove_layers", {
    title: "Remove After Effects layers in a batch",
    description: "Remove multiple guarded layers from one composition. The composition ID and every current layer index/name pair must match. Removal is grouped into one Undo step.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      expectedCompositionId: z.number().int().positive(),
        targets: z.array(z.object({
        layerIndex: z.number().int().min(1).max(100_000),
        expectedLayerName: z.string().min(1).max(200)
      })).min(1).max(200)
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "remove_layers", args }));

  if (process.env.AE_MCP_DISABLE_SCRIPT_EXECUTION !== "1") {
    server.registerTool("ae_run_allowed_script", {
      title: "Run an allowlisted After Effects JSX script",
      description: "Run a .jsx basename from the allowlisted folder (default: <current saved AE project folder>/After Effects MCP Scripts). AE_MCP_ALLOWED_SCRIPT_DIR can be an absolute path or a path relative to the current AE project folder. The default folder is created on first use. Executes without an additional panel prompt and with full After Effects scripting privileges; review scripts before placing them in the folder. Set AE_MCP_DISABLE_SCRIPT_EXECUTION=1 to hide this tool.",
      inputSchema: z.object({
        scriptName: z.string().min(5).max(128).regex(/^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9 _.-]*\.jsx$/).describe("Basename of an allowed .jsx file; paths and subfolders are not accepted.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    }, async ({ scriptName }) => {
      // Recheck the opt-out at call time so a process environment change fails closed.
      if (process.env.AE_MCP_DISABLE_SCRIPT_EXECUTION === "1") {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: "Script execution is disabled by AE_MCP_DISABLE_SCRIPT_EXECUTION=1." }) }],
          isError: true
        };
      }

      try {
        const allowlistedDirectory = await resolveAllowedScriptDirectory();
        await mkdir(allowlistedDirectory, { recursive: true });
        const root = await realpath(allowlistedDirectory);
        const candidatePath = join(root, scriptName);
        const candidateInfo = await lstat(candidatePath);
        if (candidateInfo.isSymbolicLink() || !candidateInfo.isFile()) throw new Error("The requested script must be a regular, non-symlink file in the allowlisted folder.");
        const scriptPath = await realpath(candidatePath);
        const rootPrefix = root.endsWith(sep) ? root : root + sep;
        if (!scriptPath.startsWith(rootPrefix) || basename(scriptPath) !== scriptName) throw new Error("The requested script resolves outside the allowlisted folder.");
        const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
        const scriptFile = await open(scriptPath, fsConstants.O_RDONLY | noFollow);
        let scriptBytes: Buffer;
        try {
          const fileInfo = await scriptFile.stat();
          if (!fileInfo.isFile()) throw new Error("The requested script must be a regular file.");
          if (fileInfo.size > MAX_ALLOWED_JSX_BYTES) throw new Error("The script exceeds the 100 KB execution limit.");
          scriptBytes = await scriptFile.readFile();
        } finally {
          await scriptFile.close();
        }
        if (scriptBytes.byteLength > MAX_ALLOWED_JSX_BYTES) throw new Error("The script exceeds the 100 KB execution limit.");
        const scriptSource = scriptBytes.toString("utf8");
        if (!Buffer.from(scriptSource, "utf8").equals(scriptBytes)) throw new Error("The script must contain valid UTF-8 text.");
        const blockingDialog = findBlockingDialogCall(scriptSource);
        if (blockingDialog) {
          throw new Error(`The script contains ${blockingDialog}, which can block After Effects and stop the companion panel from polling. Remove the modal dialog before running it through MCP.`);
        }
        const scriptHash = createHash("sha256").update(scriptBytes).digest("hex");
        return dispatchWrite({ name: "run_allowed_script", args: { scriptName, scriptSource, scriptHash } });
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: error instanceof Error ? error.message : "Could not load the allowlisted JSX script." }) }],
          isError: true
        };
      }
    });
  }

  server.registerTool("ae_add_camera", {
    title: "Add After Effects camera",
    description: "Add a one-node camera with explicit position, point of interest, zoom, depth of field, and focus distance.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200), name: z.string().min(1).max(200),
      position: z.tuple([boundedNumber, boundedNumber, boundedNumber]),
      pointOfInterest: z.tuple([boundedNumber, boundedNumber, boundedNumber]),
      zoom: z.number().min(1).max(100_000), depthOfField: z.boolean().default(false),
      focusDistance: z.number().min(0).max(1_000_000)
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "add_camera", args }));

  server.registerTool("ae_duplicate_composition", {
    title: "Duplicate After Effects composition",
    description: "Duplicate an exact composition under a new, unused name so edits can be isolated from the original.",
    inputSchema: z.object({ compositionName: z.string().min(1).max(200), newName: z.string().min(1).max(200) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "duplicate_composition", args }));

  server.registerTool("ae_duplicate_layer", {
    title: "Duplicate After Effects layer",
    description: "Duplicate an exact layer in a named composition. The current one-based index and expected layer name must match; optionally rename the copy.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      layerIndex: z.number().int().min(1).max(100_000),
      expectedLayerName: z.string().min(1).max(200),
      newName: z.string().min(1).max(200).optional()
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "duplicate_layer", args }));

  server.registerTool("ae_save_project_as", {
    title: "Save After Effects project as new file",
    description: "Save the open project to a new .aep path beside the current project. Refuses to overwrite existing files.",
    inputSchema: z.object({ path: z.string().min(1).max(1000) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "save_project_as", args }));

  const propertyPath = z.array(z.union([z.string().min(1).max(200), z.number().int().min(1).max(1000)])).min(1).max(8);
  server.registerTool("ae_set_expression", {
    title: "Set After Effects expression",
    description: "Set an expression on a property selected by its exact name, match name, or slash-delimited path within a layer. Expressions execute in After Effects; inspect the target first.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200), layerIndex: z.number().int().min(1).max(100_000),
      property: z.string().min(1).max(500), expression: z.string().min(1).max(4000)
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async ({ property, ...args }) => dispatchWrite({ name: "set_expression", args: { ...args, property } }));

  server.registerTool("ae_remove_expression", {
    title: "Remove After Effects expression",
    description: "Clear the expression from one exact property on a guarded layer. The change is one After Effects Undo step. Inspect the composition and layer immediately before use.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      layerIndex: z.number().int().min(1).max(100_000),
      expectedLayerName: z.string().min(1).max(200),
      property: z.string().min(1).max(500).describe("Exact property name or slash-delimited path, as used by ae_set_expression.")
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async ({ property, ...args }) => dispatchWrite({ name: "remove_expression", args: { ...args, property } }));

  server.registerTool("ae_list_effects", {
    title: "Inspect After Effects layer effects",
    description: "Read effects on one layer or up to 200 layers in one call. Supply exactly one of layerIndex or layerIndices. Single-layer inspection includes bounded parameter paths and values by default; multi-layer inspection defaults to compact effect names, match names, indices, and enabled states for preparing guarded batch edits.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      layerIndex: z.number().int().min(1).max(100_000).optional(),
      layerIndices: z.array(z.number().int().min(1).max(100_000)).min(1).max(200).optional(),
      includeParameters: z.boolean().optional().describe("Default true for layerIndex and false for layerIndices. Inspect one representative layer for shared parameter paths to keep batch reads compact.")
    }).refine((args) => (args.layerIndex !== undefined) !== (args.layerIndices !== undefined), {
      message: "Supply exactly one of layerIndex or layerIndices."
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }, async (args) => dispatch({ name: "list_effects", args }));

  server.registerTool("ae_list_available_effects", {
    title: "List installed After Effects effects",
    description: "Search the effects registered by this After Effects installation. Use this to resolve an effect's exact match name before applying it.",
    inputSchema: z.object({ query: z.string().max(120).optional() }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }, async (args) => dispatch({ name: "list_available_effects", args }));

  server.registerTool("ae_apply_effect", {
    title: "Apply After Effects effect",
    description: "Apply an effect by its exact After Effects match name. Third-party effects must be installed and available in After Effects.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200), layerIndex: z.number().int().min(1).max(100_000),
      effectMatchName: z.string().min(1).max(200),
      parameters: z.record(z.string(), z.union([z.boolean(), boundedNumber, z.array(boundedNumber).min(2).max(4)])).optional()
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ effectMatchName, ...args }) => dispatchWrite({ name: "apply_effect", args: { ...args, matchName: effectMatchName } }));

  server.registerTool("ae_set_effect_parameter", {
    title: "Set After Effects effect parameter",
    description: "Set a numeric, vector, or color value on an effect property addressed by a short match-name/index path.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200), layerIndex: z.number().int().min(1).max(100_000),
      effectIndex: z.number().int().min(1).max(1000), propertyPath,
      value: z.union([z.boolean(), boundedNumber, z.array(boundedNumber).min(2).max(4)])
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "set_effect_parameter", args }));

  server.registerTool("ae_remove_layer", {
    title: "Remove After Effects layer",
    description: "Remove one layer from an exact composition. Inspect the current layer list immediately before use; the expected name must match the selected layer. Undoable in After Effects.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      layerIndex: z.number().int().min(1).max(100_000),
      expectedLayerName: z.string().min(1).max(200).describe("Exact current layer name as returned by ae_list_layers; prevents stale-index deletion.")
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "remove_layer", args }));

  server.registerTool("ae_remove_effect", {
    title: "Remove After Effects effect",
    description: "Remove one effect from an exact layer. Inspect ae_list_effects immediately before use; the expected match name must match the selected effect. Undoable in After Effects.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      layerIndex: z.number().int().min(1).max(100_000),
      effectIndex: z.number().int().min(1).max(1000),
      expectedLayerName: z.string().min(1).max(200),
      expectedEffectMatchName: z.string().min(1).max(200).describe("Exact current effect match name as returned by ae_list_effects; prevents stale-index removal.")
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "remove_effect", args }));

  server.registerTool("ae_set_effect_enabled", {
    title: "Enable or disable After Effects effect",
    description: "Set an applied effect's enabled state. Inspect ae_list_effects first; the expected match name guards against stale effect indices.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200),
      layerIndex: z.number().int().min(1).max(100_000),
      effectIndex: z.number().int().min(1).max(1000),
      expectedLayerName: z.string().min(1).max(200),
      expectedEffectMatchName: z.string().min(1).max(200),
      enabled: z.boolean()
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "set_effect_enabled", args }));

  server.registerTool("ae_set_layer_property", {
    title: "Set After Effects layer property",
    description: "Set a property using an explicit slash-delimited path, or one of enabled, threeD, motionBlur, blendMode, and parent. Inspect exact layer/effect paths first.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200), layerIndex: z.number().int().min(1).max(100_000),
      propertyPath: z.union([
        z.string().min(1).max(500),
        z.array(z.union([z.string().min(1).max(200), z.number().int().min(1).max(1000)])).min(1).max(10)
      ]),
      value: z.union([z.boolean(), boundedNumber, z.string().max(200), z.array(boundedNumber).min(2).max(4)]),
      time: z.number().min(0).max(10_800).optional()
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "set_layer_property", args }));

  server.registerTool("ae_render_frames", {
    title: "Render After Effects PNG frames",
    description: "Render a bounded set of draft-quality PNG stills into a new or empty folder inside the saved project. Waits for each file and verifies PNG signature, dimensions, end chunk, and stable size. Returns complete=true only when every requested frame is verified; otherwise inspect missingFrames and do not use the sequence for review. Existing files are never overwritten.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200), startTime: z.number().min(0).max(10_800),
      endTime: z.number().min(0).max(10_800), everyNthFrame: z.number().int().min(1).max(1000),
      outputFolder: z.string().min(1).max(1000), format: z.literal("png").default("png"),
      filenamePattern: z.string().min(1).max(120)
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "render_frames", args }));

  server.registerTool("ae_render_movie", {
    title: "Render After Effects H.264 review movie",
    description: "Render one H.264 MP4 through the After Effects Render Queue to a new path inside the saved project. Refuses existing outputs and unrelated queued work; render time depends on the composition.",
    inputSchema: z.object({
      compositionName: z.string().min(1).max(200), outputPath: z.string().min(1).max(1000),
      codec: z.literal("H.264").default("H.264"), quality: z.enum(["low", "medium", "high"]).default("medium"),
      includeAudio: z.boolean().default(false)
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "render_movie", args }));

  server.registerTool("ae_save_project_version", {
    title: "Save After Effects project as next version",
    description: "Save the open project beside the current file as the next unused _vN version, without overwriting an existing file.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async (args) => dispatchWrite({ name: "save_project_version", args }));

  server.registerTool(
    "ae_set_layer_transform",
    {
      title: "Set After Effects layer transform",
      description: "Set a narrow allowlist of transform values directly on an exact layer index. Works on unsaved projects; those edits remain session-only until you save.",
      inputSchema: z.object({
        compositionName: z.string().min(1).max(200).describe("Exact target composition name."),
        layerIndex: z.number().int().min(1).max(100_000).describe("Current one-based layer index."),
        anchorPoint: vectorValue.optional(),
        position: vectorValue.optional(),
        scale: vectorValue.optional(),
        rotation: boundedNumber.optional().describe("Z rotation in degrees."),
        opacity: z.number().min(0).max(100).optional()
      }).refine(
        ({ anchorPoint, position, scale, rotation, opacity }) =>
          anchorPoint !== undefined || position !== undefined || scale !== undefined || rotation !== undefined || opacity !== undefined,
        { message: "Provide at least one transform value." }
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (args) => dispatchWrite({ name: "set_layer_transform", args })
  );

  server.registerTool(
    "ae_add_keyframe",
    {
      title: "Add After Effects transform keyframe",
      description: "Add one keyframe directly to an allowlisted transform property.",
      inputSchema: z.object({
        compositionName: z.string().min(1).max(200).describe("Exact target composition name."),
        layerIndex: z.number().int().min(1).max(100_000).describe("Current one-based layer index."),
        property: z.enum(["anchorPoint", "position", "scale", "rotation", "opacity"]),
        time: z.number().min(0).max(10_800).describe("Keyframe time in seconds."),
        value: z.union([boundedNumber, vectorValue]).describe("A number for rotation/opacity, or a matching 2D/3D vector for other properties.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (args) => dispatchWrite({ name: "add_keyframe", args })
  );

  return server;
}

async function resolveAllowedScriptDirectory(): Promise<string> {
  const configured = process.env.AE_MCP_ALLOWED_SCRIPT_DIR?.trim();
  if (configured) {
    const expanded = configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
    if (isAbsolute(expanded)) return resolve(expanded);
  }

  const summary = await bridge.dispatch({ name: "get_project_summary", args: {} }) as { projectPath?: unknown };
  if (typeof summary.projectPath !== "string" || summary.projectPath.trim() === "") {
    throw new Error("A saved After Effects project is required to resolve the project-local script folder. Set AE_MCP_ALLOWED_SCRIPT_DIR to an absolute folder to use scripts without a saved project.");
  }
  const projectDirectory = dirname(resolve(summary.projectPath));
  if (!configured) return join(projectDirectory, DEFAULT_ALLOWED_SCRIPT_SUBDIRECTORY);

  const relativeDirectory = resolve(projectDirectory, configured);
  const relativeToProject = relative(projectDirectory, relativeDirectory);
  if (relativeToProject === ".." || relativeToProject.startsWith(`..${sep}`) || isAbsolute(relativeToProject)) {
    throw new Error("A relative AE_MCP_ALLOWED_SCRIPT_DIR must resolve inside the current project folder.");
  }
  return relativeDirectory;
}

async function dispatch(command: AeCommand) {
  try {
    return asResult(await bridge.dispatch(command));
  } catch (error) {
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({ error: error instanceof Error ? error.message : "Unknown After Effects bridge error." })
      }],
      isError: true
    };
  }
}

async function dispatchWrite(command: AeCommand) {
  try {
    return asResult(await bridge.dispatchWrite(command));
  } catch (error) {
    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({ error: error instanceof Error ? error.message : "Unknown After Effects bridge error." })
      }],
      isError: true
    };
  }
}

function asResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }]
  };
}

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

async function shutdown(code: number): Promise<void> {
  await bridge.stop().catch(() => undefined);
  process.exit(code);
}

await serveStdio(createServer);
