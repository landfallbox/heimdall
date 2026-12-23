// Assembles the self-contained Heimdall Windows installer:
//   1. release/win-unpacked (from electron-builder --win dir)
//   2. + heimdall-uninstall.exe copied in
//   3. heimdall-pack appends payload + manifest + trailer to a copy of the
//      setup template -> release/heimdall-Setup-<version>.exe
//   4. optional Authenticode signing (CSC_LINK)
//   5. release/latest.yml with version/sha512/size for electron-updater
// Replaces the old Inno Setup flow (build/heimdall.iss).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signWindowsExecutables } from "./windows-signing.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
const version = String(packageJson.version || "").trim();
if (!version) {
  throw new Error("package.json does not define a version.");
}

const unpackedDir = join(projectRoot, "release", "win-unpacked");
const installerSrc = join(projectRoot, "build", "bin", "heimdall-installer.exe");
const packSrc = join(projectRoot, "build", "bin", "heimdall-pack.exe");
const uninstallerSrc = join(projectRoot, "build", "bin", "heimdall-uninstall.exe");
const payloadOut = join(projectRoot, "release", ".payload-build");
const setupName = `heimdall-Setup-${version}.exe`;
const setupPath = join(projectRoot, "release", setupName);
const latestYmlPath = join(projectRoot, "release", "latest.yml");
const TRAILER_MAGIC = "HEIMDPAY";

for (const [label, path] of [
  ["win-unpacked", unpackedDir],
  ["installer binary", installerSrc],
  ["pack binary", packSrc],
  ["uninstaller binary", uninstallerSrc],
]) {
  if (!existsSync(path)) {
    throw new Error(`${label} not found: ${path}`);
  }
}

for (const binary of ["heimdall-router.exe", "heimdall-native.exe"]) {
  const path = join(unpackedDir, "resources", "bin", binary);
  if (!existsSync(path)) {
    throw new Error(`expected Rust binary missing from win-unpacked: ${path}`);
  }
}

function walkFiles(directory) {
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      result.push(fullPath);
    }
  }
  return result;
}

const forbiddenRuntime = walkFiles(unpackedDir).filter(
  (file) => file.toLowerCase().endsWith("\\node.exe") || file.toLowerCase().endsWith("/node.exe"),
);
if (forbiddenRuntime.length > 0) {
  throw new Error(`packaged app must not bundle node.exe: ${forbiddenRuntime.map((file) => relative(unpackedDir, file)).join(", ")}`);
}

const templateBytes = readFileSync(installerSrc);
if (templateBytes.length >= 40 && templateBytes.subarray(templateBytes.length - 40, templateBytes.length - 32).toString("latin1") === TRAILER_MAGIC) {
  throw new Error("setup template already contains an appended payload; rebuild the Rust binaries (npm run rust:build:webview) first.");
}

// The uninstaller lives next to the app in the install directory and inside
// the payload.
copyFileSync(uninstallerSrc, join(unpackedDir, "heimdall-uninstall.exe"));

rmSync(payloadOut, { recursive: true, force: true });
mkdirSync(payloadOut, { recursive: true });

// Pack into the release copy so the build/bin template stays pristine and the
// next build starts from an unpacked installer executable.
copyFileSync(installerSrc, setupPath);
try {
  const pack = spawnSync(packSrc, [unpackedDir, setupPath, payloadOut, version], {
    cwd: projectRoot,
    stdio: "inherit",
    windowsHide: true,
  });
  if (pack.status !== 0) {
    throw new Error(`heimdall-pack exited with ${pack.status}`);
  }
  const size = statSync(setupPath).size;
  if (size <= templateBytes.length) {
    throw new Error(`heimdall-pack did not append the payload to ${setupPath}`);
  }
  if (!existsSync(setupPath)) {
    throw new Error(`installer output missing: ${setupPath}`);
  }

  // Sign after the payload is appended; the installer locates its trailer even
  // when Authenticode places the certificate table after it.
  signWindowsExecutables([setupPath]);

  const signedSize = statSync(setupPath).size;
  const sha512 = createHash("sha512").update(readFileSync(setupPath)).digest("base64");
  const releaseDate = new Date().toISOString();
  const latestYml = [
    `version: ${version}`,
    "files:",
    `  - url: ${setupName}`,
    `    sha512: ${sha512}`,
    `    size: ${signedSize}`,
    `path: ${setupName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
    "",
  ].join("\n");
  writeFileSync(latestYmlPath, latestYml, "utf8");
  console.log(`Installer ready: ${setupPath} (${signedSize} bytes)`);
  console.log(`Update metadata ready: ${latestYmlPath}`);
} finally {
  rmSync(payloadOut, { recursive: true, force: true });
}
