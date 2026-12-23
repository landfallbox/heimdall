#!/usr/bin/env node
// Validate a notifications.json file against Heimdall's remote notification schema,
// or print a starter template ready to paste into a GitHub Gist.
//
// Usage:
//   node scripts/validate-notifications.mjs <path-to-notifications.json>
//   node scripts/validate-notifications.mjs --example
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { parseRemoteNotifications } from "../src/shared/notifications-schema.ts";

const EXAMPLE_TEMPLATE = {
  schemaVersion: 1,
  updatedAt: new Date().toISOString(),
  notifications: [
    {
      id: "2026-12-sample-announcement",
      title: "Example Notice",
      body: "Replace this with your announcement text.\n\nSupports plain-text line breaks.",
      severity: "info",
      dismissible: true,
      publishedAt: new Date().toISOString(),
      minVersion: "0.25.0",
      platforms: ["win32", "darwin"],
      action: {
        label: "View details",
        url: "https://github.com/landfallbox/heimdall/releases",
      },
    },
  ],
};

const args = process.argv.slice(2);
if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
  console.log("Usage: node scripts/validate-notifications.mjs <path-to-notifications.json>");
  console.log("       node scripts/validate-notifications.mjs --example");
  process.exit(args.length === 0 ? 2 : 0);
}

if (args.includes("--example")) {
  console.log(JSON.stringify(EXAMPLE_TEMPLATE, null, 2));
  process.exit(0);
}

const targetPath = path.resolve(process.cwd(), args[0]);
const raw = JSON.parse(readFileSync(targetPath, "utf8"));
const parsed = parseRemoteNotifications(raw);
console.log(`Valid notifications.json (${parsed.notifications.length} notification(s), updatedAt=${parsed.updatedAt}).`);
