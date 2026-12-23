import assert from "node:assert/strict";
import {
  clampWindowBoundsToWorkArea,
  normalizeUiScale,
  resolveAutoUiScalePercent,
  resolveEffectiveUiScalePercent,
  stepUiScale,
} from "../src/shared/ui-scale.ts";

// 1) Pure helpers in src/ui-scale.ts
assert.equal(normalizeUiScale(undefined), "auto");
assert.equal(normalizeUiScale("bogus"), "auto");
assert.equal(normalizeUiScale(125), "auto");
assert.equal(normalizeUiScale("125"), "125");
assert.equal(normalizeUiScale("90"), "90");

assert.equal(resolveAutoUiScalePercent({ width: 2560, height: 1400 }), 100);
assert.equal(resolveAutoUiScalePercent({ width: 1720, height: 960 }), 100);
assert.equal(resolveAutoUiScalePercent({ width: 1920, height: 1032 }), 100);
assert.equal(resolveAutoUiScalePercent({ width: 1536, height: 816 }), 125);
assert.equal(resolveAutoUiScalePercent({ width: 1440, height: 860 }), 125);
assert.equal(resolveAutoUiScalePercent({ width: 1512, height: 920 }), 125);
assert.equal(resolveAutoUiScalePercent({ width: 1280, height: 672 }), 110);
assert.equal(resolveAutoUiScalePercent({ width: 1366, height: 720 }), 110);
assert.equal(resolveAutoUiScalePercent({ width: 0, height: 0 }), 100);

assert.equal(resolveEffectiveUiScalePercent("auto", { width: 1440, height: 860 }), 125);
assert.equal(resolveEffectiveUiScalePercent("150", { width: 2560, height: 1400 }), 150);
assert.equal(resolveEffectiveUiScalePercent("90", { width: 1280, height: 720 }), 90);

assert.equal(stepUiScale("auto", 125, "in"), "150");
assert.equal(stepUiScale("auto", 125, "out"), "110");
assert.equal(stepUiScale("auto", 100, "in"), "110");
assert.equal(stepUiScale("auto", 100, "out"), "90");
assert.equal(stepUiScale("150", 150, "in"), "150");
assert.equal(stepUiScale("90", 90, "out"), "90");
assert.equal(stepUiScale("125", 125, "reset"), "auto");

const largeBounds = clampWindowBoundsToWorkArea({ x: 0, y: 0, width: 2560, height: 1400 });
assert.deepEqual(largeBounds, {
  x: 660,
  y: 290,
  width: 1240,
  height: 820,
  minWidth: 800,
  minHeight: 540,
});

const smallLaptopBounds = clampWindowBoundsToWorkArea({ x: 0, y: 0, width: 1280, height: 672 });
assert.deepEqual(smallLaptopBounds, {
  x: 20,
  y: 12,
  width: 1240,
  height: 648,
  minWidth: 800,
  minHeight: 540,
});

const secondaryDisplayBounds = clampWindowBoundsToWorkArea({ x: 1920, y: 120, width: 1366, height: 720 });
assert.equal(secondaryDisplayBounds.x >= 1920, true);
assert.equal(secondaryDisplayBounds.y >= 120, true);
assert.equal(secondaryDisplayBounds.width, 1240);
assert.equal(secondaryDisplayBounds.height, 696);

const tinyBounds = clampWindowBoundsToWorkArea({ x: 0, y: 0, width: 700, height: 500 });
assert.equal(tinyBounds.minWidth, 700);
assert.equal(tinyBounds.minHeight, 500);
assert.equal(tinyBounds.width, 700);
assert.equal(tinyBounds.height, 500);

// 2) Renderer scale module in gui/src/ui-scale.ts (stubbed DOM)
const cssVars: Record<string, string> = {};
const rootStyle = {
  zoom: "",
  setProperty: (name: string, value: string) => {
    cssVars[name] = value;
  },
};
const resizeHandlers: Array<() => void> = [];
const winStub: {
  innerWidth: number;
  innerHeight: number;
  location: { search: string };
  heimdall?: { __heimdallPreload?: boolean };
  addEventListener: (type: string, cb: () => void) => void;
} = {
  innerWidth: 1440,
  innerHeight: 860,
  location: { search: "?uiScale=125&effectiveScale=125" },
  addEventListener: (type, cb) => {
    if (type === "resize") resizeHandlers.push(cb);
  },
};

(globalThis as unknown as { document: unknown }).document = {
  documentElement: { style: rootStyle },
};
(globalThis as unknown as { window: unknown }).window = winStub;

const {
  applyUiScale,
  initUiScale,
  readInitialEffectiveScaleFromUrl,
  readInitialUiScaleFromUrl,
  setKnownUiScaleFromMain,
} = await import("../gui/src/ui-scale.ts");

assert.equal(readInitialUiScaleFromUrl(), "125");
assert.equal(readInitialEffectiveScaleFromUrl(), 125);
winStub.location.search = "?uiScale=invalid&effectiveScale=999";
assert.equal(readInitialUiScaleFromUrl(), "auto");
assert.equal(readInitialEffectiveScaleFromUrl(), undefined);

// Browser preview mode: sets --ui-zoom AND CSS zoom; reacts to resize in auto mode.
assert.equal(initUiScale("auto"), 125);
assert.equal(cssVars["--ui-zoom"], "1.25");
assert.equal(rootStyle.zoom, "1.25");

winStub.innerWidth = 1920;
winStub.innerHeight = 1040;
resizeHandlers.forEach((cb) => cb());
assert.equal(cssVars["--ui-zoom"], "1");
assert.equal(rootStyle.zoom, "");

// Electron mode: sets --ui-zoom ONLY and clears CSS zoom.
winStub.heimdall = { __heimdallPreload: true };
assert.equal(setKnownUiScaleFromMain("auto", 110), 110);
assert.equal(cssVars["--ui-zoom"], "1.1");
assert.equal(rootStyle.zoom, "");
assert.equal(applyUiScale("150"), 150);
assert.equal(cssVars["--ui-zoom"], "1.5");
assert.equal(rootStyle.zoom, "");

console.log("ui-scale tests passed");
