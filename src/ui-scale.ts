export const UI_SCALE_MODES = ["auto", "90", "100", "110", "125", "150"] as const;
export type UiScaleMode = (typeof UI_SCALE_MODES)[number];

export const UI_SCALE_PRESETS = [90, 100, 110, 125, 150] as const;
export type UiScalePresetPercent = (typeof UI_SCALE_PRESETS)[number];

export const DEFAULT_WINDOW_WIDTH = 1240;
export const DEFAULT_WINDOW_HEIGHT = 820;
export const MIN_WINDOW_WIDTH = 800;
export const MIN_WINDOW_HEIGHT = 540;

export interface WorkAreaSizeLike {
  width: number;
  height: number;
}

export interface WorkAreaRectLike extends WorkAreaSizeLike {
  x: number;
  y: number;
}

export interface ClampedWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
}

/**
 * Normalizes untrusted config or query input to a supported UI scale mode.
 */
export function normalizeUiScale(value: unknown): UiScaleMode {
  if (typeof value === "string" && (UI_SCALE_MODES as readonly string[]).includes(value)) {
    return value as UiScaleMode;
  }
  return "auto";
}

/**
 * Picks the comfort scale factor for Auto mode from logical display work area.
 */
export function resolveAutoUiScalePercent(workArea: WorkAreaSizeLike): UiScalePresetPercent {
  const width = Number(workArea?.width);
  const height = Number(workArea?.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 100;
  }
  if (width >= 1720 && height >= 960) {
    return 100;
  }
  // Very compact displays (e.g. 1280x720 / 1366x768) get a gentle bump to preserve vertical room.
  if (width < 1360 || height < 760) {
    return 110;
  }
  return 125;
}

/**
 * Resolves the active zoom percentage for either Auto or a fixed preset mode.
 */
export function resolveEffectiveUiScalePercent(mode: UiScaleMode, workArea: WorkAreaSizeLike): UiScalePresetPercent {
  if (mode === "auto") {
    return resolveAutoUiScalePercent(workArea);
  }
  const numeric = Number(mode);
  if ((UI_SCALE_PRESETS as readonly number[]).includes(numeric)) {
    return numeric as UiScalePresetPercent;
  }
  return resolveAutoUiScalePercent(workArea);
}

/**
 * Steps to an adjacent fixed preset from the active scale, or resets back to Auto.
 */
export function stepUiScale(
  _currentMode: UiScaleMode,
  effectivePercent: number,
  direction: "in" | "out" | "reset",
): UiScaleMode {
  if (direction === "reset") {
    return "auto";
  }
  if (direction === "in") {
    const next = UI_SCALE_PRESETS.find((preset) => preset > effectivePercent);
    return String(next ?? UI_SCALE_PRESETS[UI_SCALE_PRESETS.length - 1]) as UiScaleMode;
  }
  for (let index = UI_SCALE_PRESETS.length - 1; index >= 0; index--) {
    if (UI_SCALE_PRESETS[index] < effectivePercent) {
      return String(UI_SCALE_PRESETS[index]) as UiScaleMode;
    }
  }
  return String(UI_SCALE_PRESETS[0]) as UiScaleMode;
}

/**
 * Fits default and minimum desktop window bounds within the active display work area.
 */
export function clampWindowBoundsToWorkArea(workArea: WorkAreaRectLike): ClampedWindowBounds {
  const safeWidth = Math.max(320, Math.round(Number(workArea.width) || DEFAULT_WINDOW_WIDTH));
  const safeHeight = Math.max(240, Math.round(Number(workArea.height) || DEFAULT_WINDOW_HEIGHT));
  const originX = Math.round(Number(workArea.x) || 0);
  const originY = Math.round(Number(workArea.y) || 0);

  const minWidth = Math.min(MIN_WINDOW_WIDTH, safeWidth);
  const minHeight = Math.min(MIN_WINDOW_HEIGHT, safeHeight);
  const marginX = safeWidth > minWidth + 24 ? 24 : 0;
  const marginY = safeHeight > minHeight + 24 ? 24 : 0;

  const width = Math.max(minWidth, Math.min(DEFAULT_WINDOW_WIDTH, safeWidth - marginX));
  const height = Math.max(minHeight, Math.min(DEFAULT_WINDOW_HEIGHT, safeHeight - marginY));

  return {
    x: Math.round(originX + (safeWidth - width) / 2),
    y: Math.round(originY + (safeHeight - height) / 2),
    width,
    height,
    minWidth,
    minHeight,
  };
}
