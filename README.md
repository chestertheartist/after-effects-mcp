# After Effects MCP

A local-first MCP server for Adobe After Effects, paired with a dockable ScriptUI companion panel. It provides structured project inspection plus typed, guarded direct-write tools.

## Why this architecture

The MCP server runs as a standard local `stdio` process. It creates an authenticated, loopback-only bridge for the companion panel. Typed tools are the default path; the allowlisted JSX tool is available by default and can be disabled with `AE_MCP_DISABLE_SCRIPT_EXECUTION=1`. Allowlisted scripts execute without an extra panel prompt and have full After Effects scripting privileges.

```
MCP host  ->  after-effects-mcp  ->  127.0.0.1 ephemeral bridge  <-  AE ScriptUI panel
```

Every server start generates a fresh pairing token and registers a separate bridge under the user application-data directory. The panel polls all live registrations, so multiple Codex tasks can coexist without overwriting one shared `connection.json`. Registrations are removed on clean shutdown, and stale process registrations are pruned when a server starts.

## Requirements

- Node.js 20 or later
- After Effects 2027: connection, project inspection, and layer transform writes were checked locally. Earlier rendering checks were performed on After Effects 26.5; render behavior on 2027 still needs a fresh end-to-end check.
- In After Effects: enable **Settings/Preferences > Scripting & Expressions > Allow Scripts To Write Files And Access Network**

## Install for development

```bash
pnpm install
pnpm run build
pnpm run bundle
```

Copy `after-effects/AfterEffectsMCP.jsx` to the After Effects **Scripts/ScriptUI Panels** folder, restart After Effects, and open **Window > After Effects MCP**. Keep the panel open while using an MCP host.

Register the built server with an MCP host using:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/after-effects-mcp/dist/index.js"]
}
```

When the server starts, the panel changes from “Waiting for the MCP server” to “Connected”. It reports how many live bridge processes it can reach. Use `ae_connection_status` to confirm that the bridge belonging to the current task is paired. `pnpm run bundle` produces the single-file MCP server at `server/after-effects-mcp.mjs` for the plugin package.

## Included MCP tools

| Tool | Effect |
| --- | --- |
| `ae_connection_status` | Reports local pairing and panel heartbeat state. |
| `ae_get_project_summary` | Reads summary metadata from the open project. |
| `ae_list_compositions` | Lists project compositions. |
| `ae_list_layers` | Lists layers from the active or named composition, with optional layout details for position, dimensions, opacity, scale, and shape fill colors. |
| `ae_get_layer_property_tree` | Lists a bounded property tree on one name-guarded layer (100 nodes by default, up to 200). Returns numeric index paths that can be passed directly to `ae_set_layer_property`. |
| `ae_create_composition`, `ae_duplicate_composition` | Create or duplicate a named composition. |
| `ae_set_composition_resolution` | Set preview sampling to Full, Half, Third, or Quarter by exact composition name and ID in one Undo step. |
| `ae_duplicate_layer` | Duplicate a layer after checking the exact composition, one-based index, and expected layer name; can assign a new name. |
| `ae_add_text_layer`, `ae_add_solid_layer`, `ae_add_shape_layer`, `ae_add_camera` | Add typed layer types with bounded parameters. Shape fills and strokes accept RGB or RGBA values; omitted alpha defaults to 1. Shape layers support rectangles, ellipses, and a diagonal path preset. Add tools report the layer's live stack index when the response is returned; AE inserts new layers at the top, so separate add calls may each correctly return index 1. Camera setup removes its partial layer if configuration fails. |
| `ae_run_script` | Batch up to 50 typed text, solid, and shape creation or layer-edit steps into one bridge call and one Undo step. Existing-layer edits support exact-name or substring selection with an expected match count. The composition is guarded by exact name and ID; this tool does not execute arbitrary JSX. |
| `ae_edit_layers` | Batch effect application/removal, effect-enable changes, effect-parameter edits, and expressions across exact index/name-guarded targets in one composition and one Undo step. Operations run in the order supplied; use this before repeated single-layer calls. |
| `ae_set_layer_transform`, `ae_set_layer_property`, `ae_add_keyframe` | Set transforms, selected layer switches/parenting, explicit property paths, and transform keyframes. |
| `ae_list_available_effects`, `ae_list_effects`, `ae_apply_effect`, `ae_set_effect_parameter` | Discover registered effects, inspect applied parameters and enabled state, apply an exact match name, and set parameters. Effects must be installed and available in After Effects. |
| `ae_set_effect_enabled`, `ae_remove_effect`, `ae_remove_layer` | Toggle an effect, remove an effect, or remove a layer. Removal requires fresh index/name guards, refuses locked layers, and is undoable in After Effects. |
| `ae_set_expression` | Set an expression on a named or match-name property path and return After Effects' compile error state. Slash paths can address effect parameters, for example `Effects/<effect name>/Exposure`. Expressions execute in After Effects and should be reviewed before use. |
| `ae_remove_expression` | Clear an expression from one exact property on a layer guarded by its current name; the entire clear is one Undo step. Already-clear properties are reported without an extra Undo entry. |
| `ae_remove_layers` | Remove multiple exact index/name-guarded layers from one exact composition in one Undo step. |
| `ae_render_frames`, `ae_render_movie` | Render selected PNG frames or an H.264 MP4 inside the saved project folder. PNG frame rendering rejects comps set to reduced resolution before writing; a later dimension mismatch removes reserved outputs and reports the comp resolution. Frame export verifies PNG structure, end marker, and stable file size; use the sequence for review only when `complete` is true and the completed count matches the expected count. Movie rendering is synchronous and may take substantial time. Outputs are not overwritten. |
| `ae_save_project_as`, `ae_save_project_version` | Save a new project file beside the current one, refusing existing paths. |

Inspection tools are marked read-only. `ae_connection_status` reports server and panel versions when the panel is connected. Most write tools require a project saved once; `ae_set_layer_transform` also works in an untitled project. Those edits are session-only until the user saves. Changes use one Undo group. A shared server-side lock and panel-enforced, cross-registration write lease wrap each write call. Competing calls receive a busy error immediately and are not queued, including while After Effects is busy rendering. Render writes use a longer lease and a default five-minute command timeout; set `AE_MCP_RENDER_TIMEOUT_MS` (30 seconds to one hour) before launching the server when a known render needs more time. If a render call times out, inspect both the Render Queue and output folder before retrying it.

In 0.8.3, the companion polls every 500 ms, reducing the expected command-pickup wait while keeping the same lease and write sequence. Start the server with `AE_MCP_DEBUG=1` to log per-bridge-command queue wait, panel cycle, and total bridge timings; these are not complete MCP-call durations. With After Effects and the matching 0.8.3 panel open, `pnpm run live -- --benchmark` makes 20 read-only project-summary calls and reports p50/p95. Compare against a recorded 0.8.2 baseline; then separately time a single write and batch on a scratch comp. This is a live benchmark, not a CI test.

`ae_run_allowed_script` is available by default. It accepts only a `.jsx` filename from `<current saved AE project folder>/After Effects MCP Scripts`, creating that folder on first use. Set `AE_MCP_ALLOWED_SCRIPT_DIR` to an absolute folder or a path relative to the current project folder, or set `AE_MCP_DISABLE_SCRIPT_EXECUTION=1` to hide the tool. Scripts run without an extra panel prompt and have After Effects' full scripting privileges. Direct calls to `alert`, `confirm`, `prompt`, or `Window("dialog")` are rejected before execution because they can block the panel's poll loop. Other indirect modal UI can still block After Effects. The panel wraps execution in an Undo group, but a script can create its own groups, so a single-step Undo is not guaranteed. File, network, or preference side effects are not reversible. Review each script before placing it in the allowlist folder.

## 0.8.3 changes

- Halved the companion poll interval from 1000 ms to 500 ms. The write lease and acquire/write/release sequence are unchanged.
- Added optional `AE_MCP_DEBUG=1` timing traces for queue wait, panel round trip, and end-to-end bridge time.
- Added an opt-in 20-call, read-only live benchmark to `test/mcp-live.mjs` (`pnpm run live -- --benchmark`).

## 0.8.2 changes

- Added `ae_edit_layers` for guarded multi-layer effect apply, remove, enable/disable, parameter edits, and expression writes, grouped into one Undo step.
- `ae_list_effects` now accepts `layerIndices` for inspecting up to 200 layers in one call. Batch reads omit parameter details by default; inspect one representative layer with `layerIndex` for shared parameter paths, or set `includeParameters: true`. Supply only one index field. Returned layer names and effect counts support the guards on `ae_edit_layers`.
- Added preflight rejection for direct modal dialog calls in allowlisted JSX (`alert`, `confirm`, `prompt`, and `Window("dialog")`). Other indirect dialogs are not detected.
- The MCP instructions now prefer typed batches and allowlisted scripts for repeated work over repeated single-layer calls.

For `applyEffect` followed by `setExpression` in the same `ae_edit_layers` call, use the effect's exact match name in the path: `ADBE Effect Parade/ADBE Slider Control/ADBE Slider Control-0001`. Existing effects may also use their displayed names, such as `Effects/Slider Control/Slider`. Batch preflight rejects an expression targeting an effect removed earlier in the plan, duplicate effect matches, or an existing property that cannot accept expressions. Parameters of a newly applied effect are checked when it is created; an invalid parameter path can still stop the batch after earlier changes, which remain in the batch's one Undo group.

## Connection registry

Bridge registrations live in `AfterEffectsMCP/connections` beneath the platform user application-data directory. Each JSON file belongs to one running MCP process, uses a loopback-only address and per-process token, and is permission-restricted where the operating system supports it. Do not copy or ship this directory.

The panel can temporarily fall back to the legacy singleton `connection.json` only when no version-2 registrations exist. This makes a panel-first upgrade possible without reintroducing the singleton race for current servers.

## Installation for MCP clients

To install, each user installs the panel into the ScriptUI Panels folder for their installed After Effects version, enables **Allow Scripts To Write Files And Access Network**, restarts After Effects, and keeps **Window > After Effects MCP** open. Each MCP client launches its own local server process; never share tokens or files from `AfterEffectsMCP/connections`.

For Claude Desktop, configure a stdio server with command `node` and the absolute path to `server/after-effects-mcp.mjs`. For Codex, add the same command and absolute path as a local MCP server in its MCP settings. Install Node.js 20 or later first. The server and panel execute direct edits without a per-action approval prompt; rely on exact-target guards, the shared write lease, and After Effects Undo. Keep a backup or versioned project when working on important files.

Before broader rollout, validate on a second Mac and Windows, confirm installation and removal for supported AE versions, and run read-only and guarded write/Undo checks. Re-run the render sequence and MP4 checks on AE 2027.

## Development

Install Node.js 20 or later and pnpm. The bundled server is in `server/after-effects-mcp.mjs`. Rebuild it with `pnpm run bundle` after changing the TypeScript source. Dependency licenses are in `third-party-licenses/`.

```bash
pnpm run check
pnpm test
pnpm run build
pnpm run smoke
pnpm run live
```

The bridge tests use simulated panels, including simultaneous MCP processes and duplicate-delivery prevention. The smoke test opens the compiled MCP process over `stdio`; neither needs After Effects. With After Effects and the companion panel open, `pnpm run live` verifies the real panel heartbeat, project summary, and composition list without changing the project. Manual QA in AE covers the cross-client busy response and lease recovery after timeout, owner exit, and panel reload.

## Release workflow

This repository is the clean release workspace. Keep private projects, connection registrations and credentials outside it. Copy reviewed changes from the private development source using `node scripts/import-source.mjs /absolute/path/to/active-source`, then review `git diff`, rebuild the bundle, and commit the intended changes. The import copies only an explicit set of source files and leaves other files alone. Update documentation and dependency licenses separately when needed.

Use `git pull --ff-only` to receive changes and `git push` to send committed changes after configuring a remote. Review the staged diff and author identity before pushing.
