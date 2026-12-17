import assert from "node:assert/strict";
import { buildTrayUpdateMenuItems, healthDetail } from "../gui/electron/tray-controller.ts";

assert.equal(healthDetail(null), "No health result is available.");
assert.equal(healthDetail(undefined), "No health result is available.");
assert.equal(healthDetail({ ok: false, url: "", processCount: 0 } as never), "Router did not report healthy.");
assert.equal(healthDetail({ ok: false, error: "ECONNREFUSED", url: "http://x", processCount: 0 } as never), "ECONNREFUSED");
assert.equal(healthDetail({ ok: false, text: "upstream text", url: "http://x", processCount: 0 } as never), "upstream text");
assert.equal(healthDetail({ ok: false, url: "http://x", body: { model: "gpt-5-mini" }, processCount: 0 } as never), "gpt-5-mini");
assert.equal(healthDetail({ ok: true, url: "http://x", processCount: 1 } as never), "http://x");

const baseUpdate = {
  supported: true,
  currentVersion: "0.27.1",
  availableVersion: "0.28.0",
  releaseName: "Heimdall v0.28.0",
  releaseNotes: "",
  progress: null,
  error: "",
  lastCheckedAt: "",
};

let clicked = "";
const handlers = {
  onDownload: () => { clicked = "download"; },
  onPause: () => { clicked = "pause"; },
  onInstall: () => { clicked = "install"; },
};

const availableItems = buildTrayUpdateMenuItems({ ...baseUpdate, status: "available" }, handlers);
assert.equal(availableItems.length, 2);
assert.equal(availableItems[1].label, "Download update 0.28.0");
availableItems[1].click?.({} as never, undefined, {} as never);
assert.equal(clicked, "download");

clicked = "";
const downloadingItems = buildTrayUpdateMenuItems(
  { ...baseUpdate, status: "downloading", progress: { percent: 42.4 } },
  handlers,
);
assert.equal(downloadingItems.length, 2);
assert.equal(downloadingItems[1].label, "Pause update download (42%)");
assert.notEqual(downloadingItems[1].enabled, false);
downloadingItems[1].click?.({} as never, undefined, {} as never);
assert.equal(clicked, "pause");

clicked = "";
const pausedItems = buildTrayUpdateMenuItems(
  { ...baseUpdate, status: "paused", progress: { percent: 42 } },
  handlers,
);
assert.equal(pausedItems.length, 2);
assert.equal(pausedItems[1].label, "Resume update 0.28.0 (42%)");
assert.notEqual(pausedItems[1].enabled, false);
pausedItems[1].click?.({} as never, undefined, {} as never);
assert.equal(clicked, "download");

const checkingPausedItems = buildTrayUpdateMenuItems(
  { ...baseUpdate, status: "checking", progress: { percent: 42 } },
  handlers,
);
assert.equal(checkingPausedItems.length, 2);
assert.equal(checkingPausedItems[1].label, "Checking updates (42% paused)…");
assert.equal(checkingPausedItems[1].enabled, false);

clicked = "";
const downloadedItems = buildTrayUpdateMenuItems(
  { ...baseUpdate, status: "downloaded", progress: { percent: 100 } },
  handlers,
);
assert.equal(downloadedItems.length, 2);
assert.equal(downloadedItems[1].label, "Install update 0.28.0");
downloadedItems[1].click?.({} as never, undefined, {} as never);
assert.equal(clicked, "install");

assert.deepEqual(buildTrayUpdateMenuItems({ ...baseUpdate, status: "not-available", availableVersion: "" }, handlers), []);

console.log("tray-controller tests passed");
