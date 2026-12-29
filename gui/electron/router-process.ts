import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { logFileName } from "../../src/shared/logger.ts";
import { getRouterBaseUrl } from "../../src/shared/router-urls.ts";
import type { NormalizedConfig } from "../../src/shared/config.ts";
import type { HealthBody, HealthState, RouterActionResult } from "../src/types.ts";
import type { Paths } from "./paths.ts";
import {
  NdjsonLineBuffer,
  parseRouterControlLine,
  serializeRouterControlMessage,
} from "./router-control.ts";

interface ManagedRouterMetadata {
  pid: number;
  instanceId: string;
  managementToken: string;
  configPath: string;
  startedAt: string;
}

interface PendingRouterReload {
  resolve: (message: { applied?: boolean; restartRequired?: boolean; restartFields?: string[] }) => void;
  reject: (error: Error) => void;
}

export interface RouterReloadResult {
  applied: boolean;
  restartRequired: boolean;
  restartFields: string[];
  reloadError: string;
}

export interface HealthOptions {
  includeProcessCount?: boolean;
  managementToken?: string;
}

export interface RouterControllerDeps {
  getPaths(): Paths;
  loadConfig(): Promise<{ config: NormalizedConfig; paths: Paths }>;
  hasUsableVendor(config: NormalizedConfig): boolean;
  getTray(): {
    setConfigurationIssue(message: string): void;
    refreshStatus(health?: HealthState | null): Promise<unknown> | unknown;
  };
  startLogFollow(): void;
  stopLogFollow(): void;
  logDirectory(): string;
  onInboxUpdated?(): void;
}

export interface RouterController {
  start(): Promise<RouterActionResult>;
  stop(): Promise<RouterActionResult>;
  restart(): Promise<RouterActionResult>;
  getHealth(configArg?: NormalizedConfig | null, options?: HealthOptions): Promise<HealthState>;
  waitForHealth(config: NormalizedConfig, options?: HealthOptions): Promise<HealthState>;
  reloadAfterSave(paths: Paths): Promise<RouterReloadResult>;
  getRunningChild(): ChildProcess | null;
  stopManagedChild(child: ChildProcess, timeoutMs?: number): Promise<void>;
}

export function createRouterController(deps: RouterControllerDeps): RouterController {
  let routerLifecycleQueue: Promise<unknown> = Promise.resolve();
  let managedRouterChild: ChildProcess | null = null;
  const pendingRouterReloads = new Map<string, PendingRouterReload>();

  function enqueueRouterLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = routerLifecycleQueue.then(operation, operation);
    routerLifecycleQueue = result.catch(() => null);
    return result;
  }

  async function getManagedRouterMetadata(paths: Paths = deps.getPaths()): Promise<ManagedRouterMetadata | null> {
    try {
      const metadata = JSON.parse(await fs.readFile(paths.pidPath, "utf8")) as Partial<ManagedRouterMetadata>;
      if (!Number.isInteger(metadata.pid) || (metadata.pid as number) <= 0 || !metadata.instanceId) {
        await removeRouterPid(paths);
        return null;
      }
      if (await isProcessRunning(metadata.pid as number)) {
        return metadata as ManagedRouterMetadata;
      }
      await removeRouterPid(paths);
      return null;
    } catch {
      await removeRouterPid(paths);
      return null;
    }
  }

  async function writeRouterPid(paths: Paths, metadata: ManagedRouterMetadata): Promise<void> {
    mkdirSync(dirname(paths.pidPath), { recursive: true });
    await fs.writeFile(paths.pidPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  }

  async function removeRouterPid(paths: Paths = deps.getPaths()): Promise<void> {
    await fs.rm(paths.pidPath, { force: true }).catch(() => null);
  }

  async function isProcessRunning(pid: number): Promise<boolean> {
    if (!Number.isInteger(pid) || pid <= 0) {
      return false;
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  async function countRouterProcesses(paths: Paths = deps.getPaths()): Promise<number> {
    return (await getManagedRouterMetadata(paths)) ? 1 : 0;
  }

  async function removeRouterPidForInstance(paths: Paths, instanceId: string): Promise<void> {
    try {
      const metadata = JSON.parse(await fs.readFile(paths.pidPath, "utf8")) as { instanceId?: string };
      if (metadata.instanceId === instanceId) {
        await removeRouterPid(paths);
      }
    } catch {
      // Stale or missing pid files are ignored.
    }
  }

  function requestRouterConfigReload(child: ChildProcess, timeoutMs = 3000): Promise<RouterReloadResult> {
    const requestId = randomUUID();
    return new Promise((resolvePromise, rejectPromise) => {
      const timeout = setTimeout(() => {
        pendingRouterReloads.delete(requestId);
        rejectPromise(new Error("Router config reload timed out."));
      }, timeoutMs);
      pendingRouterReloads.set(requestId, {
        resolve: (message) => {
          clearTimeout(timeout);
          resolvePromise({
            applied: message.applied === true,
            restartRequired: message.restartRequired === true,
            restartFields: Array.isArray(message.restartFields) ? message.restartFields : [],
            reloadError: "",
          });
        },
        reject: (error) => {
          clearTimeout(timeout);
          rejectPromise(error);
        },
      });

      try {
        if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
          throw new Error("Router control channel is not writable.");
        }
        child.stdin.write(serializeRouterControlMessage({ type: "reload-config", requestId }), (error) => {
          if (!error) {
            return;
          }
          const pending = pendingRouterReloads.get(requestId);
          pendingRouterReloads.delete(requestId);
          pending?.reject(error instanceof Error ? error : new Error(String(error)));
        });
      } catch (error) {
        pendingRouterReloads.delete(requestId);
        clearTimeout(timeout);
        rejectPromise(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async function prepareProcessLog(paths: Paths): Promise<{ path: string; offset: number }> {
    const path = join(paths.dataDir, "logs", "router-process.log");
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.appendFile(path, `\n[${new Date().toISOString()}] Starting Router\n`, "utf8");
    const { size } = await fs.stat(path);
    return { path, offset: size };
  }

  async function readProcessLogSince(path: string, offset: number, maxBytes = 8192): Promise<string> {
    try {
      const handle = await fs.open(path, "r");
      try {
        const { size } = await handle.stat();
        const available = Math.max(0, size - offset);
        const length = Math.min(available, maxBytes);
        if (!length) {
          return "";
        }
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, size - length);
        return buffer.toString("utf8").trim();
      } finally {
        await handle.close();
      }
    } catch {
      return "";
    }
  }

  function waitForChildSpawn(child: ChildProcess): Promise<void> {
    return new Promise((resolvePromise, rejectPromise) => {
      child.once("spawn", resolvePromise);
      child.once("error", rejectPromise);
    });
  }

  function summarizeProcessOutput(output: string): string {
    const lines = String(output || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return lines.find((line) => /^Error(?:\s|\[|:)/.test(line)) || lines.at(-1) || "";
  }

  async function recordRouterStartFailure(message: string, processLogPath: string): Promise<void> {
    try {
      const logDirectory = deps.logDirectory();
      await fs.mkdir(logDirectory, { recursive: true });
      await fs.appendFile(join(logDirectory, logFileName(new Date())), `${JSON.stringify({
        time: new Date().toISOString(),
        level: "error",
        event: "router_start_failed",
        errorMessage: message,
        processLogPath,
      })}\n`, "utf8");
    } catch {
      // The startup result still carries the error when diagnostic logging fails.
    }
  }

  function getRunningChild(): ChildProcess | null {
    if (!managedRouterChild || managedRouterChild.exitCode !== null || managedRouterChild.signalCode !== null) {
      return null;
    }
    return managedRouterChild;
  }

  function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise((resolvePromise) => {
      const onExit = () => {
        clearTimeout(timeout);
        resolvePromise(true);
      };
      const timeout = setTimeout(() => {
        child.off("exit", onExit);
        resolvePromise(false);
      }, timeoutMs);
      child.once("exit", onExit);
    });
  }

  async function stopManagedChild(child: ChildProcess, timeoutMs = 3000): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(serializeRouterControlMessage({ type: "shutdown" }));
      }
    } catch {
      // The process may already be gone.
    }
    if (await waitForChildExit(child, timeoutMs)) {
      return;
    }
    child.kill("SIGKILL");
    if (!await waitForChildExit(child, timeoutMs)) {
      throw new Error("Router process did not exit after forced termination.");
    }
  }

  function trackManagedRouterChild(child: ChildProcess, paths: Paths, instanceId: string) {
    managedRouterChild = child;
    deps.startLogFollow();

    const lineBuffer = new NdjsonLineBuffer();
    child.stdout?.on("data", (chunk: Buffer | string) => {
      for (const line of lineBuffer.push(chunk.toString())) {
        const message = parseRouterControlLine(line);
        if (!message || message.type === "router_ready") {
          continue;
        }
        if (message.type === "inbox-updated") {
          deps.onInboxUpdated?.();
          continue;
        }
        const pending = pendingRouterReloads.get(message.requestId);
        if (!pending) {
          continue;
        }
        pendingRouterReloads.delete(message.requestId);
        if (message.type === "config-reloaded") {
          pending.resolve(message);
        } else {
          pending.reject(new Error(message.error || "Router config reload failed."));
        }
      }
    });

    const clearManagedChild = () => {
      if (managedRouterChild === child) {
        managedRouterChild = null;
        deps.stopLogFollow();
      }
      for (const [requestId, pending] of pendingRouterReloads) {
        pendingRouterReloads.delete(requestId);
        pending.reject(new Error("Router exited before config reload completed."));
      }
      void removeRouterPidForInstance(paths, instanceId);
    };

    child.once("exit", clearManagedChild);
    child.once("error", () => {
      if (!child.pid) {
        clearManagedChild();
      }
    });
  }

  async function waitForHealth(config: NormalizedConfig, options: HealthOptions = {}): Promise<HealthState> {
    for (let index = 0; index < 8; index += 1) {
      const health = await getHealth(config, { ...options, includeProcessCount: false });
      if (health.ok) {
        return health;
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    }
    return getHealth(config, options);
  }

  async function getHealth(configArg: NormalizedConfig | null = null, options: HealthOptions = {}): Promise<HealthState> {
    const includeProcessCount = options.includeProcessCount !== false;
    const loaded = configArg ? { config: configArg, paths: deps.getPaths() } : await deps.loadConfig();
    const url = `${getRouterBaseUrl(loaded.config)}/health`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const headers: Record<string, string> = options.managementToken
      ? { "x-router-management-token": options.managementToken }
      : loaded.config.router.apiKey
        ? { authorization: `Bearer ${loaded.config.router.apiKey}` }
        : {};

    try {
      const response = await fetch(url, { headers, signal: controller.signal });
      const text = await response.text();
      let body: HealthBody | null = null;
      try {
        body = JSON.parse(text) as HealthBody;
      } catch {
        body = null;
      }
      const processCount = !response.ok && includeProcessCount ? await countRouterProcesses(loaded.paths) : 0;
      return { ok: response.ok, status: response.status, url, body, text, processCount };
    } catch (error) {
      return {
        ok: false,
        url,
        error: (error as Error).name === "AbortError" ? "Health check timed out." : (error as Error).message,
        processCount: includeProcessCount ? await countRouterProcesses(loaded.paths) : 0,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function startRouterInternal(): Promise<RouterActionResult> {
    const { config, paths } = await deps.loadConfig();
    const tray = deps.getTray();

    if (!deps.hasUsableVendor(config)) {
      const message = "No enabled vendor is configured. Add or enable a vendor before starting Router.";
      tray.setConfigurationIssue(message);
      throw new Error(message);
    }

    const existingHealth = await getHealth(config, { includeProcessCount: true });
    if (existingHealth.ok || Number(existingHealth.processCount || 0) > 0) {
      await tray.refreshStatus(existingHealth);
      deps.startLogFollow();
      return { started: false, via: "existing", health: existingHealth };
    }

    const processLog = await prepareProcessLog(paths);
    const processLogFd = openSync(processLog.path, "a");
    const instanceId = randomUUID();
    const managementToken = randomBytes(32).toString("base64url");
    let child: ChildProcess;
    try {
      child = spawn(paths.routerPath, [], {
        cwd: paths.childProcessCwd,
        env: {
          ...process.env,
          ROUTER_CONFIG: paths.configPath,
          HEIMDALL_DATA_DIR: paths.dataDir,
          HEIMDALL_INSTANCE_ID: instanceId,
          HEIMDALL_MANAGEMENT_TOKEN: managementToken,
        },
        stdio: ["pipe", "pipe", processLogFd],
        windowsHide: true,
      });
      trackManagedRouterChild(child, paths, instanceId);
    } finally {
      closeSync(processLogFd);
    }

    try {
      await waitForChildSpawn(child);
    } catch (error) {
      const health = await getHealth(config);
      const message = `Router process could not start: ${(error as Error).message || String(error)}`;
      const failedHealth: HealthState = { ...health, ok: false, error: message, processLogPath: processLog.path };
      await recordRouterStartFailure(message, processLog.path);
      await tray.refreshStatus(failedHealth);
      return { started: false, via: "process", health: failedHealth, error: message };
    }

    await writeRouterPid(paths, {
      pid: child.pid as number,
      instanceId,
      managementToken,
      configPath: paths.configPath,
      startedAt: new Date().toISOString(),
    });
    const health = await waitForHealth(config, { managementToken });
    if (!health.ok || health.body?.instanceId !== instanceId) {
      await stopManagedChild(child);
      await removeRouterPid(paths);
      const output = await readProcessLogSince(processLog.path, processLog.offset);
      const detail = summarizeProcessOutput(output) || health.error || "Router process exited before becoming healthy.";
      const message = `Router failed to start: ${detail}`;
      const failedHealth: HealthState = { ...health, error: message, processLogPath: processLog.path };
      await recordRouterStartFailure(message, processLog.path);
      await tray.refreshStatus(failedHealth);
      return { started: false, via: "process", pid: child.pid, health: failedHealth, error: message };
    }
    await tray.refreshStatus(health);
    return { started: true, via: "process", pid: child.pid, health };
  }

  async function stopRouterInternal(): Promise<RouterActionResult> {
    deps.stopLogFollow();
    const paths = deps.getPaths();
    const tray = deps.getTray();
    const child = getRunningChild();
    if (child) {
      await stopManagedChild(child);
      await removeRouterPid(paths);
      const health = await getHealth();
      await tray.refreshStatus(health);
      return { stopped: true, health };
    }

    const metadata = await getManagedRouterMetadata(paths);
    if (!metadata) {
      const health = await getHealth(null, { includeProcessCount: false });
      if (health.ok) {
        throw new Error("The running Router is not managed by this app instance and cannot be stopped safely.");
      }
      return { stopped: true, health };
    }

    const { config } = await deps.loadConfig();
    const managedHealth = await getHealth(config, { includeProcessCount: false, managementToken: metadata.managementToken });
    if (managedHealth.body?.instanceId !== metadata.instanceId) {
      throw new Error("Refusing to stop a process whose Router instance identity could not be verified.");
    }
    await terminateProcess(metadata.pid);
    await removeRouterPid(paths);
    const health = await getHealth();
    await tray.refreshStatus(health);
    return { stopped: true, health };
  }

  async function terminateProcess(pid: number): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 0) {
      return;
    }
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        throw error;
      }
      return;
    }
    await waitForProcessExit(pid);
    if (await isProcessRunning(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }

  async function waitForProcessExit(pid: number, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!await isProcessRunning(pid)) {
        return;
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
  }

  async function reloadAfterSave(paths: Paths): Promise<RouterReloadResult> {
    const child = getRunningChild();
    if (child) {
      try {
        return await requestRouterConfigReload(child);
      } catch (error) {
        return {
          applied: false,
          restartRequired: true,
          restartFields: [],
          reloadError: (error as Error).message || String(error),
        };
      }
    }
    const metadata = await getManagedRouterMetadata(paths);
    if (metadata) {
      return {
        applied: false,
        restartRequired: true,
        restartFields: [],
        reloadError: "The running Router is not connected to this app instance. Restart it to apply the saved settings.",
      };
    }
    return { applied: false, restartRequired: false, restartFields: [], reloadError: "" };
  }

  return {
    start: () => enqueueRouterLifecycle(startRouterInternal),
    stop: () => enqueueRouterLifecycle(stopRouterInternal),
    restart: () => enqueueRouterLifecycle(async () => {
      await stopRouterInternal();
      return startRouterInternal();
    }),
    getHealth,
    waitForHealth,
    reloadAfterSave,
    getRunningChild,
    stopManagedChild,
  };
}
