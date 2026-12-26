import { join, resolve } from "node:path";

/**
 * Single source of truth for Heimdall's runtime mode, identity, paths, and
 * host-integration isolation rules.
 *
 * Follows the VS Code dogfooding pattern:
 * - Packaged builds ("prod") use the OS user profile + optional data-location.ini pointer.
 * - Unpackaged builds ("dev") use a separate identity ("Heimdall Dev" / local.heimdall.dev),
 *   an isolated workspace inside the repository (`.dev-data/`), and disable host-level
 *   side effects (pointer file, login startup, real auto-update, VS Code sync, global hotkey,
 *   agent hooks) unless explicitly opted in for targeted testing.
 */
export const DEV_DATA_DIR_NAME = ".dev-data";
export const PROD_APP_DISPLAY_NAME = "Heimdall";
export const DEV_APP_DISPLAY_NAME = "Heimdall Dev";
export const PROD_APP_USER_MODEL_ID = "local.heimdall";
export const DEV_APP_USER_MODEL_ID = "local.heimdall.dev";
export const PROD_DEFAULT_PORT = 4000;
export const DEV_DEFAULT_PORT = 4100;

export type RuntimeMode = "prod" | "dev";

export interface DevWorkspacePaths {
  rootDir: string;
  userDataDir: string;
  dataDir: string;
  configPath: string;
}

export interface RuntimeCapabilities {
  /** Allow changing/migrating the data directory and reading/writing data-location.ini. */
  dataDirMigration: boolean;
  /** Allow registering OS login startup. */
  loginStartup: boolean;
  /** Allow real GitHub auto-update checks/downloads. */
  autoUpdate: boolean;
  /** Allow auto-initializing / modifying real agent hook files in the user's home directory. */
  agentHooks: boolean;
  /** Allow writing to VS Code's chatLanguageModels.json. */
  vsCodeSync: boolean;
  /** Allow registering the OS-level global hotkey for Agent Inbox. */
  globalHotkey: boolean;
}

export interface RuntimeProfile {
  mode: RuntimeMode;
  isDevelopment: boolean;
  isPackaged: boolean;
  appName: string;
  appUserModelId: string;
  defaultPort: number;
  /** Root folder of the isolated in-repo dev workspace (null in prod). */
  devWorkspaceRoot: string | null;
  /** True only for standard packaged launches where data-location.ini should be consulted. */
  usePointerFile: boolean;
  /** Electron userData directory (window state, caches, single-instance lock). */
  userDataDir: string;
  /** Router/app data directory (config.json, logs/, usage/, inbox/, pricing caches). */
  dataDir: string;
  /** Effective config.json path. */
  configPath: string;
  /** True when userDataDir was explicitly overridden by CLI or env. */
  hasExplicitUserDataDir: boolean;
  /** True when dataDir was explicitly overridden by CLI or env. */
  hasExplicitDataDir: boolean;
  capabilities: RuntimeCapabilities;
}

export interface ResolveRuntimeProfileOptions {
  isPackaged: boolean;
  projectRoot: string;
  platformDefaultUserDataDir: string;
  env?: NodeJS.ProcessEnv;
  argv?: string[];
}

export function resolveExplicitDataDirArg(args: string[] = []): string {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--data-dir") {
      return String(args[index + 1] || "").trim();
    }
    if (arg.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length).trim();
    }
  }
  return "";
}

export function resolveDevWorkspacePaths(projectRoot: string, variant = ""): DevWorkspacePaths {
  const normalizedVariant = String(variant || "").trim();
  const rootDir = join(resolve(projectRoot), DEV_DATA_DIR_NAME);
  const userDataDir = join(rootDir, normalizedVariant ? `electron-${normalizedVariant}` : "electron");
  const dataDir = join(rootDir, normalizedVariant ? `data-${normalizedVariant}` : "data");
  return {
    rootDir,
    userDataDir,
    dataDir,
    configPath: join(dataDir, "config.json"),
  };
}

function nonEmpty(value: string | undefined): string {
  return String(value || "").trim();
}

export function resolveRuntimeProfile(options: ResolveRuntimeProfileOptions): RuntimeProfile {
  const { isPackaged, projectRoot, platformDefaultUserDataDir } = options;
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;

  const isDevelopment = !isPackaged;
  const mode: RuntimeMode = isPackaged ? "prod" : "dev";
  const cliDataDir = resolveExplicitDataDirArg(argv);
  const envUserDataDir = nonEmpty(env.HEIMDALL_USER_DATA_DIR);
  const envDataDir = nonEmpty(env.HEIMDALL_DATA_DIR);
  const envConfigPath = nonEmpty(env.ROUTER_CONFIG);
  const devWorkspace = isDevelopment ? resolveDevWorkspacePaths(projectRoot) : null;

  const hasExplicitUserDataDir = Boolean(cliDataDir || envUserDataDir);
  const hasExplicitDataDir = Boolean(cliDataDir || envDataDir);

  // Precedence:
  //   1. Explicit --data-dir CLI flag
  //   2. Explicit HEIMDALL_USER_DATA_DIR / HEIMDALL_DATA_DIR env vars
  //   3. Dev: <repo>/.dev-data/{electron,data}
  //      Prod: OS default userData (data-location.ini pointer is applied by main.ts when usePointerFile is true)
  const userDataDir = cliDataDir
    || envUserDataDir
    || (devWorkspace ? devWorkspace.userDataDir : platformDefaultUserDataDir);

  const dataDir = envDataDir
    || cliDataDir
    || (devWorkspace ? devWorkspace.dataDir : userDataDir);

  const configPath = envConfigPath || join(dataDir, "config.json");
  const usePointerFile = isPackaged && !hasExplicitUserDataDir && !hasExplicitDataDir;
  const hasIsolatedOverride = Boolean(envConfigPath || envUserDataDir || envDataDir);

  return {
    mode,
    isDevelopment,
    isPackaged,
    appName: isDevelopment ? DEV_APP_DISPLAY_NAME : PROD_APP_DISPLAY_NAME,
    appUserModelId: isDevelopment ? DEV_APP_USER_MODEL_ID : PROD_APP_USER_MODEL_ID,
    defaultPort: isDevelopment ? DEV_DEFAULT_PORT : PROD_DEFAULT_PORT,
    devWorkspaceRoot: devWorkspace ? devWorkspace.rootDir : null,
    usePointerFile,
    userDataDir,
    dataDir,
    configPath,
    hasExplicitUserDataDir,
    hasExplicitDataDir,
    capabilities: {
      dataDirMigration: isPackaged,
      loginStartup: isPackaged,
      autoUpdate: isPackaged,
      agentHooks: isPackaged && !hasIsolatedOverride,
      vsCodeSync: isPackaged || Boolean(nonEmpty(env.HEIMDALL_VSCODE_MODELS_FILE)),
      globalHotkey: isPackaged || env.HEIMDALL_DEV_ALLOW_GLOBAL_HOTKEY === "1",
    },
  };
}
