// electron-builder lifecycle hooks: fail fast when the packaged layout drifts
// from what the Rust packaging scripts produce, and verify hardened-runtime
// signatures on the macOS nested binary after signing.
const { spawnSync } = require("node:child_process");
const { existsSync, readdirSync } = require("node:fs");
const path = require("node:path");

function findFiles(directory, name, matches = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      findFiles(fullPath, name, matches);
    } else if (entry.isFile() && entry.name.toLowerCase() === name) {
      matches.push(fullPath);
    }
  }
  return matches;
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status})${output ? `: ${output}` : ""}`);
  }
  return output;
}

exports.afterPack = async (context) => {
  const { electronPlatformName, appOutDir } = context;
  if (electronPlatformName === "darwin") {
    // Per-architecture staging directories are merged by lipo afterwards.
    if (appOutDir.endsWith("-temp")) {
      return;
    }
    const appPath = path.join(appOutDir, `${context.packager.appInfo.productFilename}.app`);
    const router = path.join(appPath, "Contents", "Resources", "bin", "heimdall-router");
    if (!existsSync(router)) {
      throw new Error(`macOS bundle is missing the bundled router: ${router}`);
    }
    return;
  }
  if (electronPlatformName === "win32") {
    const resourcesBin = path.join(appOutDir, "resources", "bin");
    for (const binary of ["heimdall-router.exe", "heimdall-native.exe"]) {
      const file = path.join(resourcesBin, binary);
      if (!existsSync(file)) {
        throw new Error(`Windows package is missing bundled binary: ${file}`);
      }
    }
    const nodeRuntimes = findFiles(appOutDir, "node.exe");
    if (nodeRuntimes.length > 0) {
      throw new Error(`Windows package must not bundle node.exe: ${nodeRuntimes.join(", ")}`);
    }
  }
};

exports.afterSign = async (context) => {
  if (context.electronPlatformName !== "darwin") {
    return;
  }
  const hasSigningCert = Boolean(process.env.CSC_LINK && process.env.CSC_LINK.trim());
  if (!hasSigningCert && process.env.CSC_IDENTITY_AUTO_DISCOVERY === "false") {
    console.log("Skipping macOS codesign verification (unsigned build).");
    return;
  }
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const router = path.join(appPath, "Contents", "Resources", "bin", "heimdall-router");
  run("codesign", ["--verify", "--strict", "--verbose=2", router]);
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);
  const details = run("codesign", ["--display", "--verbose=2", router]);
  if (!/\bruntime\b/.test(details)) {
    throw new Error("bundled macOS router was signed without the hardened runtime flag");
  }
};
