import electron from "electron";
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRuntimeProfile } from "./runtime-profile.ts";

const { app } = electron;
const __dirname = dirname(fileURLToPath(import.meta.url));

export interface Paths {
  appDir: string;
  dataDir: string;
  configPath: string;
  routerPath: string;
  nativeHelperPath: string;
  pidPath: string;
  packageRoot: string;
  /** Real on-disk directory safe to use as a child-process working directory. */
  childProcessCwd: string;
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function looksLikeAppDir(path: string): boolean {
  if (!isDirectory(path)) {
    return false;
  }
  return existsSync(join(path, "package.json"))
      || existsSync(join(path, "src", "shared"))
    || existsSync(join(path, "crates", "heimdall-router"))
    || existsSync(join(path, "gui"));
}

export function resolveAppDir(): string {
  const candidates: string[] = [];
  if (process.env.HEIMDALL_APP_DIR) {
    candidates.push(process.env.HEIMDALL_APP_DIR);
  }
  if (app.isPackaged) {
    candidates.push(
      resolve(process.resourcesPath, "app.asar.unpacked"),
      resolve(process.resourcesPath, "app"),
    );
  }
  candidates.push(
    resolve(__dirname, "..", "..", "app"),
    resolve(__dirname, "..", ".."),
    resolve(process.resourcesPath || "", "app"),
  );

  for (const candidate of candidates) {
    if (looksLikeAppDir(candidate)) {
      return candidate;
    }
  }

  const fallback = app.isPackaged ? process.resourcesPath : resolve(__dirname, "..", "..");
  if (fallback && isDirectory(fallback)) {
    return fallback;
  }
  throw new Error("Could not find the Heimdall application directory.");
}

function routerBinaryName(): string {
  return process.platform === "win32" ? "heimdall-router.exe" : "heimdall-router";
}

function nativeHelperBinaryName(): string {
  return process.platform === "win32" ? "heimdall-native.exe" : "heimdall-native";
}

export function resolveRouterPath(packageRoot: string): string {
  if (process.env.HEIMDALL_ROUTER_BIN) {
    return process.env.HEIMDALL_ROUTER_BIN;
  }
  const name = routerBinaryName();
  const repoRoot = resolve(__dirname, "..", "..");
  const candidates = app.isPackaged
    ? [
      join(process.resourcesPath, "bin", name),
      join(packageRoot, "bin", name),
    ]
    : [
      join(repoRoot, "target", "release", name),
      join(repoRoot, "target", "debug", name),
      join(packageRoot, "bin", name),
    ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export function resolveNativeHelperPath(packageRoot: string): string {
  if (process.env.HEIMDALL_NATIVE_HELPER_BIN) {
    return process.env.HEIMDALL_NATIVE_HELPER_BIN;
  }
  const name = nativeHelperBinaryName();
  const repoRoot = resolve(__dirname, "..", "..");
  const candidates = app.isPackaged
    ? [
      join(process.resourcesPath, "bin", name),
      join(packageRoot, "bin", name),
    ]
    : [
      join(repoRoot, "target", "release", name),
      join(repoRoot, "target", "debug", name),
      join(packageRoot, "bin", name),
    ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export function getPaths(): Paths {
  const appDir = resolveAppDir();
  // For packaged builds the data directory is Electron's userData folder, which
  // configureRuntimeIdentity() redirects to the location stored in the pointer file.
  // For unpackaged dev runs, resolveRuntimeProfile() isolates data under <repo>/.dev-data/data.
  const profile = resolveRuntimeProfile({
    isPackaged: app.isPackaged,
    projectRoot: appDir,
    platformDefaultUserDataDir: app.getPath("userData"),
    env: process.env,
    argv: process.argv,
  });
  const dataDir = profile.dataDir;
  const configPath = profile.configPath;
  const pidPath = join(dataDir, "router.pid");
  const packageRoot = app.isPackaged ? process.resourcesPath : dirname(appDir);
  // In packaged mode `appDir` resolves inside the virtual `app.asar` archive, which
  // Windows CreateProcess cannot use as a working directory (spawn ENOENT). Use a
  // real on-disk directory for child processes; the router receives all paths via env.
  const childProcessCwd = app.isPackaged ? process.resourcesPath : appDir;
  const routerPath = resolveRouterPath(packageRoot);
  const nativeHelperPath = resolveNativeHelperPath(packageRoot);

  return {
    appDir,
    dataDir,
    configPath,
    routerPath,
    nativeHelperPath,
    pidPath,
    packageRoot,
    childProcessCwd,
  };
}
