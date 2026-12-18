import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual, randomBytes } from "node:crypto";
import { chmod, link, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { performance } from "node:perf_hooks";
import { join } from "node:path";

export const BRIDGE_CONFIG_DIRECTORY = "AfterEffectsMCP";
export const BRIDGE_CONNECTIONS_DIRECTORY = "connections";
export const DEFAULT_COMMAND_TIMEOUT_MS = 50_000;
const WRITE_LEASE_TTL_MS = 60_000;
const WRITE_TIMEOUT_MARGIN_MS = 10_000;
const MAX_RENDER_TIMEOUT_MS = 3_600_000;
const DEFAULT_SCRIPT_EXECUTION_TIMEOUT_MS = 120_000;
const MAX_SCRIPT_EXECUTION_TIMEOUT_MS = 300_000;
const WRITE_LOCK_FILE = "write-lease.lock";

export type AeCommandName =
  | "get_project_summary"
  | "list_compositions"
  | "list_layers"
  | "list_layer_property_tree"
  | "list_effects"
  | "list_available_effects"
  | "create_composition"
  | "set_composition_resolution"
  | "add_text_layer"
  | "add_solid_layer"
  | "add_shape_layer"
  | "add_camera"
  | "duplicate_composition"
  | "duplicate_layer"
  | "save_project_as"
  | "set_layer_transform"
  | "add_keyframe"
  | "set_expression"
  | "remove_expression"
  | "run_script"
  | "run_allowed_script"
  | "edit_layers"
  | "apply_effect"
  | "set_effect_parameter"
  | "remove_layer"
  | "remove_layers"
  | "remove_effect"
  | "set_effect_enabled"
  | "set_layer_property"
  | "render_frames"
  | "render_movie"
  | "save_project_version"
  | "acquire_write_lease"
  | "release_write_lease";

export interface AeCommand {
  name: AeCommandName;
  args: Record<string, unknown>;
  leaseId?: string;
}

interface QueuedCommand {
  id: string;
  command: AeCommand;
  expiresAt: number;
  enqueuedAt: number;
  claimedAt?: number;
  claimed: boolean;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

interface BridgeConfig {
  protocolVersion: 2;
  instanceId: string;
  pid: number;
  host: "127.0.0.1";
  port: number;
  token: string;
  createdAt: string;
}

export interface BridgeStatus {
  companionConnected: boolean;
  lastPollAt: string | null;
  panelVersion: string | null;
  instanceId: string;
  configPath: string;
}

export interface AeBridgeOptions {
  configDirectory?: string;
  commandTimeoutMs?: number;
}

/**
 * The sole network boundary between an MCP process and After Effects.
 * It only listens on loopback and requires a fresh per-process pairing token.
 */
export class AeBridge {
  private readonly configDirectory: string;
  private readonly connectionsDirectory: string;
  private readonly configPath: string;
  private readonly writeLockPath: string;
  private readonly writeRecoveryPath: string;
  private readonly commandTimeoutMs: number;
  private readonly debug = process.env.AE_MCP_DEBUG === "1";
  private readonly instanceId = randomUUID();
  private readonly token = randomBytes(32).toString("hex");
  private readonly queue: QueuedCommand[] = [];
  private server: Server | undefined;
  private lastPoll: number | undefined;
  private panelVersion: string | undefined;
  private expectedHost: string | undefined;

  constructor(options: AeBridgeOptions = {}) {
    this.configDirectory = options.configDirectory ?? defaultConfigDirectory();
    this.connectionsDirectory = join(this.configDirectory, BRIDGE_CONNECTIONS_DIRECTORY);
    this.configPath = join(this.connectionsDirectory, `${this.instanceId}.json`);
    this.writeLockPath = join(this.connectionsDirectory, WRITE_LOCK_FILE);
    this.writeRecoveryPath = `${this.writeLockPath}.recovery`;
    this.commandTimeoutMs = options.commandTimeoutMs ?? configuredCommandTimeoutMs();
  }

  async start(): Promise<void> {
    if (this.server) {
      return;
    }

    await mkdir(this.connectionsDirectory, { recursive: true });
    await chmod(this.configDirectory, 0o700).catch(() => undefined);
    await chmod(this.connectionsDirectory, 0o700).catch(() => undefined);
    await this.cleanupStaleConfigs();
    this.server = createServer((request, response) => this.handleRequest(request, response));

    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(0, "127.0.0.1", () => {
        this.server?.off("error", reject);
        resolve();
      });
    });

    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("The After Effects bridge did not receive a TCP port.");
    }
    this.expectedHost = `127.0.0.1:${address.port}`;

    const config: BridgeConfig = {
      protocolVersion: 2,
      instanceId: this.instanceId,
      pid: process.pid,
      host: "127.0.0.1",
      port: address.port,
      token: this.token,
      createdAt: new Date().toISOString()
    };
    await this.writeConfig(config);
    this.debugLog(`registered ${this.instanceId} on 127.0.0.1:${address.port}`);
  }

  status(): BridgeStatus {
    return {
      companionConnected: this.lastPoll !== undefined && Date.now() - this.lastPoll < 5_000,
      lastPollAt: this.lastPoll ? new Date(this.lastPoll).toISOString() : null,
      panelVersion: this.panelVersion ?? null,
      instanceId: this.instanceId,
      configPath: this.configPath
    };
  }

  dispatch(command: AeCommand, timeoutMs = this.commandTimeoutMs): Promise<unknown> {
    if (!this.server) {
      return Promise.reject(new Error("The After Effects bridge has not started."));
    }

    return new Promise<unknown>((resolve, reject) => {
      const enqueuedAt = performance.now();
      const queued: QueuedCommand = {
        id: randomUUID(),
        command,
        expiresAt: Date.now() + timeoutMs,
        enqueuedAt,
        claimed: false,
        resolve,
        reject
      };
      this.queue.push(queued);
      setTimeout(() => this.expire(queued.id), timeoutMs).unref();
    });
  }

  async dispatchWrite(command: AeCommand): Promise<unknown> {
    const isRender = command.name === "render_frames" || command.name === "render_movie";
    const isAllowedScript = command.name === "run_allowed_script";
    const timeoutMs = isRender
      ? configuredRenderTimeoutMs()
      : isAllowedScript
        ? configuredScriptExecutionTimeoutMs()
        : Math.min(this.commandTimeoutMs, WRITE_LEASE_TTL_MS - WRITE_TIMEOUT_MARGIN_MS);
    const leaseTtlMs = isRender || isAllowedScript
      ? Math.min(MAX_RENDER_TIMEOUT_MS, timeoutMs + WRITE_TIMEOUT_MARGIN_MS)
      : WRITE_LEASE_TTL_MS;
    await this.acquireProcessWriteLock(leaseTtlMs);
    try {
      let acquired: unknown;
      try {
        acquired = await this.dispatch({ name: "acquire_write_lease", args: { ttlMs: leaseTtlMs } }, timeoutMs);
      } catch (error: unknown) {
        if (isBridgeTimeout(error)) {
          throw new Error(`Timed out acquiring the After Effects write lease. No write was sent; a late lease may remain busy for up to ${Math.ceil(leaseTtlMs / 1000)} seconds.`);
        }
        throw error;
      }
      const leaseId = acquired && typeof acquired === "object" && !Array.isArray(acquired)
        ? (acquired as { leaseId?: unknown }).leaseId
        : undefined;
      if (typeof leaseId !== "string" || leaseId.length === 0) {
        throw new Error("The After Effects panel returned an invalid write lease.");
      }

      try {
        try {
          return await this.dispatch({ ...command, leaseId }, timeoutMs);
        } catch (error: unknown) {
          if (isBridgeTimeout(error)) {
            throw new Error("The After Effects write timed out; its outcome is unknown. Inspect the project before retrying.");
          }
          throw error;
        }
      } finally {
        await this.dispatch({
          name: "release_write_lease",
          args: {},
          leaseId
        }, timeoutMs).catch(() => undefined);
      }
    } finally {
      await this.releaseProcessWriteLock().catch(() => undefined);
    }
  }

  private async acquireProcessWriteLock(ttlMs: number): Promise<void> {
    const lock = {
      instanceId: this.instanceId,
      pid: process.pid,
      expiresAt: Date.now() + ttlMs
    };
    if (await this.createProcessWriteLock(lock)) {
      return;
    }

    let recoveryHandle;
    try {
      recoveryHandle = await open(this.writeRecoveryPath, "wx", 0o600);
    } catch (error: unknown) {
      if (isFileExistsError(error)) {
        throw new Error("BUSY: another After Effects MCP registration holds the write lease.");
      }
      throw error;
    }
    try {
      const existing = await readFile(this.writeLockPath, "utf8").then((value) => {
        try {
          return JSON.parse(value) as { pid?: unknown; expiresAt?: unknown };
        } catch {
          return undefined;
        }
      }).catch(() => undefined);
      const alive = existing && typeof existing.pid === "number" && isProcessAlive(existing.pid);
      const unexpired = existing && typeof existing.expiresAt === "number" && existing.expiresAt > Date.now();
      if (alive || unexpired) {
        throw new Error("BUSY: another After Effects MCP registration holds the write lease.");
      }

      await rm(this.writeLockPath, { force: true }).catch(() => undefined);
      if (!await this.createProcessWriteLock(lock)) {
        throw new Error("BUSY: another After Effects MCP registration holds the write lease.");
      }
    } finally {
      await recoveryHandle.close().catch(() => undefined);
      await rm(this.writeRecoveryPath, { force: true }).catch(() => undefined);
    }
  }

  private async createProcessWriteLock(lock: { instanceId: string; pid: number; expiresAt: number }): Promise<boolean> {
    const temporaryPath = `${this.writeLockPath}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(lock), { flag: "wx", mode: 0o600 });
    try {
      await link(temporaryPath, this.writeLockPath);
      return true;
    } catch (error: unknown) {
      if (isFileExistsError(error)) {
        return false;
      }
      throw error;
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  private async releaseProcessWriteLock(): Promise<void> {
    const current = await readFile(this.writeLockPath, "utf8").then((value) => {
      try {
        return JSON.parse(value) as { instanceId?: unknown };
      } catch {
        return undefined;
      }
    }).catch(() => undefined);
    if (current?.instanceId === this.instanceId) {
      await rm(this.writeLockPath, { force: true });
    }
  }

  async stop(): Promise<void> {
    const queued = this.queue.splice(0);
    for (const command of queued) {
      command.reject(new Error("The After Effects bridge stopped before the command ran."));
    }

    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await this.removeConfigIfOwned();
  }

  private handleRequest(request: IncomingMessage, response: ServerResponse): void {
    if (request.headers.host !== this.expectedHost || request.headers.origin !== undefined) {
      this.debugLog(`rejected unexpected Host or Origin on ${request.method ?? "UNKNOWN"}`);
      sendJson(response, 403, { error: "Forbidden." });
      return;
    }
    if (!this.isAuthorized(request)) {
      this.debugLog(`rejected unauthorized ${request.method ?? "UNKNOWN"} ${request.url ?? "/"}`);
      sendJson(response, 401, { error: "Unauthorized." });
      return;
    }

    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && path === "/v1/commands/next") {
      this.lastPoll = Date.now();
      const panelVersion = request.headers["x-ae-mcp-panel-version"];
      if (typeof panelVersion === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(panelVersion)) {
        this.panelVersion = panelVersion;
      }
      const command = this.nextCommand();
      if (!command) {
        response.writeHead(204);
        response.end();
        return;
      }
      this.debugLog(`claimed ${command.command.name} ${command.id} queueWaitMs=${durationMs((command.claimedAt ?? performance.now()) - command.enqueuedAt)}`);
      sendJson(response, 200, {
        id: command.id,
        name: command.command.name,
        args: command.command.args,
        leaseId: command.command.leaseId,
        expiresAt: command.expiresAt
      });
      return;
    }

    const resultMatch = /^\/v1\/commands\/([0-9a-f-]+)\/result$/i.exec(path);
    if (request.method === "POST" && resultMatch) {
      this.readJsonBody(request)
        .then((body) => {
          const queued = this.queue.find((command) => command.id === resultMatch[1]);
          if (!queued) {
            sendJson(response, 404, { error: "Command not found or expired." });
            return;
          }
          this.remove(queued.id);
          const completedAt = performance.now();
          const claimedAt = queued.claimedAt ?? completedAt;
          const timing = `queueWaitMs=${durationMs(claimedAt - queued.enqueuedAt)} panelCycleMs=${durationMs(completedAt - claimedAt)} totalMs=${durationMs(completedAt - queued.enqueuedAt)}`;
          if (body && body.ok === true) {
            this.debugLog(`completed ${queued.command.name} ${queued.id} ${timing}`);
            queued.resolve(body.result ?? null);
          } else {
            const message = typeof body?.error === "string" ? body.error : "After Effects rejected the command.";
            this.debugLog(`failed ${queued.command.name} ${queued.id} ${timing}: ${message}`);
            queued.reject(new Error(message));
          }
          sendJson(response, 200, { ok: true });
        })
        .catch((error: unknown) => {
          sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid JSON." });
        });
      return;
    }

    sendJson(response, 404, { error: "Not found." });
  }

  private isAuthorized(request: IncomingMessage): boolean {
    const supplied = request.headers["x-ae-mcp-token"];
    if (typeof supplied !== "string") {
      return false;
    }
    const expectedBuffer = Buffer.from(this.token, "utf8");
    const suppliedBuffer = Buffer.from(supplied, "utf8");
    return expectedBuffer.length === suppliedBuffer.length && timingSafeEqual(expectedBuffer, suppliedBuffer);
  }

  private nextCommand(): QueuedCommand | undefined {
    const now = Date.now();
    while (this.queue.length > 0) {
      const command = this.queue[0];
      if (command.expiresAt > now) {
        if (command.claimed) {
          return undefined;
        }
        command.claimed = true;
        command.claimedAt = performance.now();
        return command;
      }
      this.queue.shift();
      command.reject(new Error("Timed out waiting for the After Effects companion panel."));
    }
    return undefined;
  }

  private expire(id: string): void {
    const command = this.queue.find((item) => item.id === id);
    if (!command || command.expiresAt > Date.now()) {
      return;
    }
    this.remove(id);
    command.reject(new Error("Timed out waiting for the After Effects companion panel."));
  }

  private remove(id: string): void {
    const index = this.queue.findIndex((command) => command.id === id);
    if (index >= 0) {
      this.queue.splice(index, 1);
    }
  }

  private async readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
    let raw = "";
    for await (const chunk of request) {
      raw += chunk;
      if (raw.length > 1_000_000) {
        throw new Error("Request body is too large.");
      }
    }
    if (!raw) {
      throw new Error("A JSON body is required.");
    }
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("JSON body must be an object.");
    }
    return value as Record<string, unknown>;
  }

  private async removeConfigIfOwned(): Promise<void> {
    try {
      const existing: unknown = JSON.parse(await readFile(this.configPath, "utf8"));
      if (
        !existing ||
        typeof existing !== "object" ||
        Array.isArray(existing) ||
        (existing as { token?: unknown }).token !== this.token
      ) {
        return;
      }
      await rm(this.configPath, { force: true });
    } catch (error: unknown) {
      if ((error as { code?: unknown }).code !== "ENOENT") {
        throw error;
      }
    }
  }

  private async writeConfig(config: BridgeConfig): Promise<void> {
    const temporaryPath = `${this.configPath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    await chmod(temporaryPath, 0o600).catch(() => undefined);
    await rename(temporaryPath, this.configPath);
  }

  private async cleanupStaleConfigs(): Promise<void> {
    const entries = await readdir(this.connectionsDirectory, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        return;
      }
      const path = join(this.connectionsDirectory, entry.name);
      try {
        const value: unknown = JSON.parse(await readFile(path, "utf8"));
        const pid = value && typeof value === "object" && !Array.isArray(value)
          ? (value as { pid?: unknown }).pid
          : undefined;
        if (typeof pid !== "number" || !isProcessAlive(pid)) {
          await rm(path, { force: true });
        }
      } catch {
        await rm(path, { force: true });
      }
    }));
  }

  private debugLog(message: string): void {
    if (this.debug) {
      process.stderr.write(`[after-effects-mcp] ${message}\n`);
    }
  }
}

export function defaultConfigDirectory(): string {
  if (process.env.AE_MCP_CONFIG_DIR) {
    return process.env.AE_MCP_CONFIG_DIR;
  }
  if (platform() === "darwin") {
    return join(homedir(), "Library", "Application Support", BRIDGE_CONFIG_DIRECTORY);
  }
  if (platform() === "win32") {
    return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), BRIDGE_CONFIG_DIRECTORY);
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), BRIDGE_CONFIG_DIRECTORY);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store"
  });
  response.end(payload);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as { code?: unknown }).code === "EPERM";
  }
}

function isFileExistsError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "EEXIST");
}

function configuredCommandTimeoutMs(): number {
  const configured = Number.parseInt(process.env.AE_MCP_COMMAND_TIMEOUT_MS ?? "", 10);
  if (Number.isInteger(configured) && configured >= 1_000 && configured <= 300_000) {
    return configured;
  }
  return DEFAULT_COMMAND_TIMEOUT_MS;
}

function durationMs(value: number): string {
  return Math.max(0, value).toFixed(1);
}

function configuredRenderTimeoutMs(): number {
  const configured = Number.parseInt(process.env.AE_MCP_RENDER_TIMEOUT_MS ?? "", 10);
  if (Number.isInteger(configured) && configured >= 30_000 && configured <= MAX_RENDER_TIMEOUT_MS) return configured;
  return 300_000;
}

function configuredScriptExecutionTimeoutMs(): number {
  const configured = Number.parseInt(
    process.env.AE_MCP_SCRIPT_TIMEOUT_MS ?? process.env.AE_MCP_SCRIPT_CONFIRMATION_TIMEOUT_MS ?? "",
    10
  );
  if (Number.isInteger(configured) && configured >= 30_000 && configured <= MAX_SCRIPT_EXECUTION_TIMEOUT_MS) return configured;
  return DEFAULT_SCRIPT_EXECUTION_TIMEOUT_MS;
}

function isBridgeTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === "Timed out waiting for the After Effects companion panel.";
}
