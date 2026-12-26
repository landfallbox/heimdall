import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import electronPath from "electron";
import { createServer } from "vite";
import { seedDevData } from "../gui/electron/dev-seed.ts";
import {
  DEV_DATA_DIR_NAME,
  DEV_DEFAULT_PORT,
  resolveDevWorkspacePaths,
} from "../gui/electron/runtime-profile.ts";

const DEV_FLAGS = new Set([
  "--fresh",
  "--seed",
  "--no-seed",
  "--mock-update",
  "--mock-update-error",
  "--mock-notification",
]);

const requestedArgs = process.argv.slice(2);
const freshArg = requestedArgs.includes("--fresh");
const forceSeedArg = requestedArgs.includes("--seed");
const noSeedArg = requestedArgs.includes("--no-seed");
const mockUpdateArg = requestedArgs.includes("--mock-update");
const mockUpdateErrorArg = requestedArgs.includes("--mock-update-error");
const mockNotificationArg = requestedArgs.includes("--mock-notification");
const forwardedArgs = requestedArgs.filter((arg) => !DEV_FLAGS.has(arg));
const startsHidden = forwardedArgs.some((arg) => ["--hidden", "--background", "--minimized", "--tray"].includes(arg));

const projectRoot = resolve(".");
const isMockUpdate = mockUpdateArg || mockUpdateErrorArg;
const previewVariant = mockUpdateErrorArg ? "update-error-preview" : mockUpdateArg ? "update-preview" : "";
const workspace = resolveDevWorkspacePaths(projectRoot, previewVariant);

// Explicit env vars still win when debugging a specific directory or config file.
const devUserDataDir = process.env.HEIMDALL_USER_DATA_DIR || workspace.userDataDir;
const devRouterDataDir = process.env.HEIMDALL_DATA_DIR || workspace.dataDir;
const devConfigPath = process.env.ROUTER_CONFIG || join(devRouterDataDir, "config.json");
const defaultPort = process.env.HEIMDALL_DEFAULT_PORT
  || (mockUpdateErrorArg ? "4300" : isMockUpdate ? "4200" : String(DEV_DEFAULT_PORT));

if (freshArg) {
  for (const target of [workspace.userDataDir, workspace.dataDir]) {
    if (resolve(target).startsWith(resolve(workspace.rootDir))) {
      rmSync(target, { recursive: true, force: true });
    }
  }
}

mkdirSync(devUserDataDir, { recursive: true });
mkdirSync(devRouterDataDir, { recursive: true });
mkdirSync(dirname(devConfigPath), { recursive: true });

let seedSummary = "skipped";
if (forceSeedArg || (!noSeedArg && !existsSync(devConfigPath))) {
  const result = seedDevData(devRouterDataDir, {
    configPath: devConfigPath,
    defaultPort: Number(defaultPort) || DEV_DEFAULT_PORT,
    force: forceSeedArg,
  });
  seedSummary = result.seeded.length > 0
    ? `seeded ${result.seeded.length} file(s)`
    : "already initialized";
} else if (noSeedArg) {
  seedSummary = "disabled (--no-seed)";
}

console.log([
  `[heimdall-dev] workspace: ${DEV_DATA_DIR_NAME}/${previewVariant ? ` (${previewVariant})` : ""}`,
  `[heimdall-dev] electron userData: ${devUserDataDir}`,
  `[heimdall-dev] router dataDir:    ${devRouterDataDir}`,
  `[heimdall-dev] config:            ${devConfigPath}`,
  `[heimdall-dev] default port:      ${defaultPort}`,
  `[heimdall-dev] lifecycle:         ${freshArg ? "fresh reset" : "persistent"} | seed: ${seedSummary}`,
].join("\n"));

const server = await createServer({
  configFile: resolve("gui/vite.config.js"),
});

await server.listen();
server.printUrls();

const rendererUrl = server.resolvedUrls?.local?.[0] || "http://127.0.0.1:5173/";

const electron = spawn(electronPath, [projectRoot, ...forwardedArgs], {
  env: {
    ...process.env,
    ELECTRON_RENDERER_URL: rendererUrl,
    HEIMDALL_APP_DIR: projectRoot,
    HEIMDALL_DATA_DIR: devRouterDataDir,
    HEIMDALL_DEFAULT_PORT: defaultPort,
    HEIMDALL_LOG_LEVEL: process.env.HEIMDALL_LOG_LEVEL || "debug",
    HEIMDALL_MOCK_UPDATE: mockUpdateErrorArg ? "download-error" : mockUpdateArg ? "available" : process.env.HEIMDALL_MOCK_UPDATE,
    HEIMDALL_MOCK_NOTIFICATIONS: mockNotificationArg ? "1" : process.env.HEIMDALL_MOCK_NOTIFICATIONS,
    HEIMDALL_START_HIDDEN: startsHidden ? "1" : process.env.HEIMDALL_START_HIDDEN,
    HEIMDALL_USER_DATA_DIR: devUserDataDir,
    ROUTER_CONFIG: devConfigPath,
  },
  stdio: "inherit",
  windowsHide: false,
});

async function shutdown(code = 0) {
  electron.kill();
  await server.close();
  process.exit(code);
}

electron.on("exit", async (code) => {
  await server.close();
  process.exit(code ?? 0);
});

process.on("SIGINT", () => {
  void shutdown(0);
});

process.on("SIGTERM", () => {
  void shutdown(0);
});
