// Optional Authenticode signing for the shipped Rust binaries and the final
// setup executable. Reuses electron-builder's CSC_LINK / CSC_KEY_PASSWORD
// credentials; without a certificate the build continues unsigned.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMESTAMP_URL = "http://timestamp.digicert.com";

export function isWindowsSigningConfigured() {
  return process.platform === "win32" && Boolean(String(process.env.CSC_LINK || "").trim());
}

function findSigntool() {
  const explicit = String(process.env.HEIMDALL_SIGNTOOL || "").trim();
  if (explicit && existsSync(explicit)) {
    return explicit;
  }
  const where = spawnSync("where", ["signtool.exe"], { encoding: "utf8", windowsHide: true });
  const fromPath = String(where.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && existsSync(line));
  if (fromPath) {
    return fromPath;
  }
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].filter(Boolean);
  for (const root of roots) {
    const binDir = join(root, "Windows Kits", "10", "bin");
    if (!existsSync(binDir)) {
      continue;
    }
    for (const version of readdirSync(binDir).sort().reverse()) {
      const candidate = join(binDir, version, "x64", "signtool.exe");
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function materializeCertificate(cscLink) {
  if (existsSync(cscLink)) {
    return { path: cscLink, cleanup: () => {} };
  }
  const payload = cscLink.startsWith("data:") ? cscLink.slice(cscLink.indexOf(",") + 1) : cscLink;
  const decoded = Buffer.from(payload, "base64");
  if (decoded.length === 0) {
    throw new Error("CSC_LINK is neither an existing certificate file nor base64-encoded PFX data.");
  }
  const dir = mkdtempSync(join(tmpdir(), "heimdall-signing-"));
  const pfxPath = join(dir, "certificate.pfx");
  writeFileSync(pfxPath, decoded);
  return {
    path: pfxPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Signs the given executables with signtool when CSC_LINK is configured.
 * Returns true when files were signed, false when signing was skipped.
 */
export function signWindowsExecutables(files) {
  if (process.platform !== "win32") {
    return false;
  }
  const cscLink = String(process.env.CSC_LINK || "").trim();
  if (!cscLink) {
    console.log("Windows signing certificate not configured (CSC_LINK); skipping signing, build stays unsigned.");
    return false;
  }
  const signtool = findSigntool();
  if (!signtool) {
    throw new Error("CSC_LINK is configured but signtool.exe was not found. Install the Windows SDK or set HEIMDALL_SIGNTOOL.");
  }
  const timestampUrl = String(process.env.HEIMDALL_SIGNING_TIMESTAMP_URL || DEFAULT_TIMESTAMP_URL).trim();
  const password = String(process.env.CSC_KEY_PASSWORD || "");
  const certificate = materializeCertificate(cscLink);
  try {
    for (const file of files) {
      if (!existsSync(file)) {
        throw new Error(`Cannot sign missing file: ${file}`);
      }
      const args = ["sign", "/fd", "SHA256", "/f", certificate.path];
      if (password) {
        args.push("/p", password);
      }
      args.push("/tr", timestampUrl, "/td", "SHA256", file);
      const result = spawnSync(signtool, args, {
        encoding: "utf8",
        windowsHide: true,
      });
      if (result.status !== 0) {
        const detail = String(result.stderr || result.stdout || "").trim();
        throw new Error(`signtool failed for ${file} (exit ${result.status})${detail ? `: ${detail}` : ""}`);
      }
      console.log(`signed ${file}`);
    }
    return true;
  } finally {
    certificate.cleanup();
  }
}
