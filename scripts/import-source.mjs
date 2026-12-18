import { copyFile, mkdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const destination = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const input = process.argv[2];
if (!input) throw new Error("Provide the private Active Source directory as the first argument.");
const source = await realpath(resolve(input));
if (source === await realpath(destination)) throw new Error("Source and release workspace must differ.");
const files = [
  "src/bridge.ts", "src/index.ts", "src/script-safety.ts",
  "src/bridge.test.ts", "src/panel-batch-inspection.test.ts", "src/script-safety.test.ts",
  "after-effects/AfterEffectsMCP.jsx", "scripts/build-plugin.mjs",
  "test/mcp-live.mjs", "test/mcp-smoke.mjs", "package.json", "pnpm-lock.yaml",
  "pnpm-workspace.yaml", "tsconfig.json"
];
for (const file of files) {
  const target = join(destination, file);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(join(source, file), target);
}
process.stdout.write("Imported source files. Review the diff and rebuild the server bundle.\n");
