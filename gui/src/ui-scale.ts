import {
  UI_SCALE_PRESETS,
  normalizeUiScale,
  resolveEffectiveUiScalePercent,
  type UiScaleMode,
  type UiScalePresetPercent,
} from "../../src/shared/ui-scale.ts";

let currentMode: UiScaleMode = "auto";
let effectivePercentFromMain: UiScalePresetPercent | null = null;
let currentEffectivePercent: UiScalePresetPercent = 100;
let resizeListenerBound = false;

function isElectronShell(): boolean {
  return typeof window !== "undefined"
    && Boolean((window.heimdall as { __heimdallPreload?: boolean } | undefined)?.__heimdallPreload);
}

function getBrowserViewportSize(): { width: number; height: number } {
  if (typeof window === "undefined") {
    return { width: 1280, height: 800 };
  }
  const width = window.innerWidth || window.screen?.availWidth || 1280;
  const height = window.innerHeight || window.screen?.availHeight || 800;
  return { width, height };
}

function writeDomScale(percent: UiScalePresetPercent): void {
  currentEffectivePercent = percent;
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  const factor = percent / 100;
  root.style.setProperty("--ui-zoom", String(factor));
  // Electron relies on native webContents.setZoomFactor; CSS zoom is strictly for browser previews.
  if (!isElectronShell()) {
    root.style.zoom = percent === 100 ? "" : String(factor);
  } else if (root.style.zoom) {
    root.style.zoom = "";
  }
}

export function getEffectiveUiScalePercent(): UiScalePresetPercent {
  return currentEffectivePercent;
}

export function setKnownUiScaleFromMain(mode: UiScaleMode, effectivePercent: number): UiScalePresetPercent {
  currentMode = normalizeUiScale(mode);
  if ((UI_SCALE_PRESETS as readonly number[]).includes(effectivePercent)) {
    effectivePercentFromMain = effectivePercent as UiScalePresetPercent;
  }
  return applyUiScale(currentMode, effectivePercentFromMain ?? undefined);
}

export function applyUiScale(mode: UiScaleMode, effectiveOverride?: number): UiScalePresetPercent {
  const normalizedMode = normalizeUiScale(mode);
  currentMode = normalizedMode;
  if (effectiveOverride !== undefined && (UI_SCALE_PRESETS as readonly number[]).includes(effectiveOverride)) {
    effectivePercentFromMain = effectiveOverride as UiScalePresetPercent;
  }

  let resolved: UiScalePresetPercent;
  if (normalizedMode !== "auto") {
    resolved = Number(normalizedMode) as UiScalePresetPercent;
  } else if (isElectronShell() && effectivePercentFromMain !== null) {
    resolved = effectivePercentFromMain;
  } else {
    resolved = resolveEffectiveUiScalePercent("auto", getBrowserViewportSize());
  }

  writeDomScale(resolved);
  return resolved;
}

export function initUiScale(mode: UiScaleMode, effectiveOverride?: number): UiScalePresetPercent {
  const applied = applyUiScale(mode, effectiveOverride);
  if (typeof window !== "undefined" && !isElectronShell() && !resizeListenerBound) {
    resizeListenerBound = true;
    window.addEventListener("resize", () => {
      if (currentMode === "auto") {
        applyUiScale("auto");
      }
    });
  }
  return applied;
}

export function readInitialUiScaleFromUrl(): UiScaleMode {
  try {
    const param = new URLSearchParams(window.location.search).get("uiScale");
    return normalizeUiScale(param);
  } catch {
    return "auto";
  }
}

export function readInitialEffectiveScaleFromUrl(): number | undefined {
  try {
    const raw = new URLSearchParams(window.location.search).get("effectiveScale");
    if (!raw) {
      return undefined;
    }
    const parsed = Number(raw);
    return (UI_SCALE_PRESETS as readonly number[]).includes(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
