// Builds the Rust workspace release binaries into build/bin for packaging:
//   heimdall-router(.exe)    -> packaged next to the Electron app
//   heimdall-native(.exe)   -> packaged native helper
//   heimdall-uninstall(.exe) -> copied into the install directory
// On macOS, also produces the universal (x64 + arm64) heimdall-router.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signWindowsExecutables } from "./windows-signing.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binDir = join(projectRoot, "build", "bin");

function runCargo(args) {
  const result = spawnSync("cargo", args, {
    cwd: projectRoot,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`cargo ${args.join(" ")} exited with ${result.status}`);
  }
}

mkdirSync(binDir, { recursive: true });

// The webview2 feature belongs to the installer crate only; router/native
// always build without it.
runCargo(["build", "--release", "-p", "heimdall-router", "-p", "heimdall-native"]);

// The installer (with the interactive WebView2 wizard) needs its own feature;
// `--bins` builds installer + uninstaller + pack.
const installerArgs = ["build", "--release"];
if (process.argv.includes("--with-webview")) {
  installerArgs.push("--features", "webview2");
}
installerArgs.push("-p", "heimdall-installer", "--bins");
runCargo(installerArgs);

const binaryName = (base) => (process.platform === "win32" ? `${base}.exe` : base);
for (const base of ["heimdall-router", "heimdall-native"]) {
  const target = join(projectRoot, "target", "release", binaryName(base));
  if (!existsSync(target)) {
    throw new Error(`expected Rust binary missing: ${target}`);
  }
  copyFileSync(target, join(binDir, binaryName(base)));
  console.log(`staged ${binaryName(base)}`);
}

if (process.platform === "win32") {
  for (const base of ["heimdall-installer", "heimdall-pack", "heimdall-uninstall"]) {
    const target = join(projectRoot, "target", "release", `${base}.exe`);
    if (!existsSync(target)) {
      throw new Error(`expected ${base} missing: ${target}`);
    }
    copyFileSync(target, join(binDir, `${base}.exe`));
    console.log(`staged ${base}.exe`);
  }
  // Sign the binaries that ship inside the app payload / install directory
  // before electron-builder and the payload packer consume them. The setup
  // executable itself is signed after its payload is appended.
  signWindowsExecutables([
    join(binDir, "heimdall-router.exe"),
    join(binDir, "heimdall-native.exe"),
    join(binDir, "heimdall-uninstall.exe"),
  ]);
}

if (process.platform === "darwin") {
  // Build both architectures, then lipo them into universal binaries.
  for (const base of ["heimdall-router", "heimdall-native"]) {
    runCargo(["build", "--release", "-p", base, "--target", "x86_64-apple-darwin"]);
    runCargo(["build", "--release", "-p", base, "--target", "aarch64-apple-darwin"]);
    const x64 = join(projectRoot, "target", "x86_64-apple-darwin", "release", base);
    const arm = join(projectRoot, "target", "aarch64-apple-darwin", "release", base);
    const universal = join(binDir, base);
    rmSync(universal, { force: true });
    const lipo = spawnSync("lipo", ["-create", "-output", universal, x64, arm], {
      stdio: "inherit",
    });
    if (lipo.status !== 0) {
      throw new Error(`lipo (${base}) exited with ${lipo.status}`);
    }
    console.log(`staged universal ${base}`);
  }
}

console.log(`Rust binaries ready in ${binDir}`);
