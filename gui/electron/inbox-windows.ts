import { app, BrowserWindow, nativeTheme, screen, type WebContents } from "electron";
import type { CapsulePosition } from "../../src/shared/inbox.ts";

const POPUP_WIDTH = 344;
const POPUP_DEFAULT_HEIGHT = 224;
const POPUP_MIN_HEIGHT = 112;
const POPUP_MAX_HEIGHT = 420;
const POPUP_HIDE_ANIM_MS = 230;
const CAPSULE_WIDTH = 152;
const CAPSULE_HEIGHT = 68;
const CAPSULE_EDGE_INSET = 16;

type PopupAlignX = "left" | "center" | "right";
type PopupAlignY = "top" | "bottom";

export interface InboxWindowsOptions {
  preloadPath: string;
  rendererDistIndex: string;
  validateRendererUrl(url: string): string;
  getTheme(): "system" | "light" | "dark";
  onCapsuleMoved(pos: CapsulePosition): void;
}

export interface InboxWindowsManager {
  isTrustedSender(sender: WebContents): boolean;
  broadcast(channel: string, payload: unknown): void;
  warmPopup(): void;
  showPopup(anchor?: "cursor" | "capsule"): void;
  hidePopup(immediate?: boolean): void;
  togglePopup(anchor?: "cursor" | "capsule"): void;
  isPopupVisible(): boolean;
  resizePopup(height: number): void;
  setCapsuleVisible(visible: boolean, position: CapsulePosition | null): void;
  moveCapsule(x: number, y: number): void;
  setTheme(theme: "system" | "light" | "dark"): void;
  dispose(): void;
}

function clampToWorkArea(x: number, y: number, width: number, height: number, workArea: Electron.Rectangle): { x: number; y: number } {
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - height);
  return {
    x: Math.round(Math.min(Math.max(x, workArea.x), maxX)),
    y: Math.round(Math.min(Math.max(y, workArea.y), maxY)),
  };
}

export function createInboxWindows(options: InboxWindowsOptions): InboxWindowsManager {
  let popupWindow: BrowserWindow | null = null;
  let capsuleWindow: BrowserWindow | null = null;
  let capsuleSaveTimer: NodeJS.Timeout | null = null;
  let popupHideTimer: NodeJS.Timeout | null = null;
  let popupVisibilitySeq = 0;
  let popupLogicalOpen = false;
  let lastPopupHeight = POPUP_DEFAULT_HEIGHT;
  let lastAlignX: PopupAlignX = "center";
  let lastAlignY: PopupAlignY = "top";

  function sendPopupVisibility(visible: boolean) {
    popupVisibilitySeq += 1;
    popupLogicalOpen = visible;
    if (popupWindow && !popupWindow.isDestroyed() && !popupWindow.webContents.isDestroyed()) {
      popupWindow.webContents.send("inbox:popupVisibility", {
        visible,
        seq: popupVisibilitySeq,
        alignX: lastAlignX,
        alignY: lastAlignY,
      });
    }
  }

  function cancelPendingHide() {
    if (popupHideTimer) {
      clearTimeout(popupHideTimer);
      popupHideTimer = null;
    }
  }

  function loadHashRoute(win: BrowserWindow, hash: string) {
    const theme = options.getTheme();
    const osDark = String(nativeTheme.shouldUseDarkColors);
    const rendererUrl = process.env.ELECTRON_RENDERER_URL;
    if (rendererUrl) {
      const url = new URL(options.validateRendererUrl(rendererUrl));
      url.searchParams.set("theme", theme);
      url.searchParams.set("osDark", osDark);
      url.hash = hash;
      void win.loadURL(url.toString());
    } else {
      void win.loadFile(options.rendererDistIndex, {
        hash,
        query: { theme, osDark },
      });
    }
  }

  function ensurePopupWindow(): BrowserWindow {
    if (popupWindow && !popupWindow.isDestroyed()) {
      return popupWindow;
    }
    const win = new BrowserWindow({
      width: POPUP_WIDTH,
      height: lastPopupHeight,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      hasShadow: false,
      roundedCorners: false,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.setMenu(null);
    win.setAlwaysOnTop(true, "pop-up-menu");
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.on("blur", () => {
      if (popupLogicalOpen) {
        hidePopupInternal(false);
      }
    });
    win.once("closed", () => {
      cancelPendingHide();
      popupLogicalOpen = false;
      if (popupWindow === win) {
        popupWindow = null;
      }
    });
    loadHashRoute(win, "/inbox-popup");
    popupWindow = win;
    return win;
  }

  function defaultCapsulePosition(): CapsulePosition {
    const display = screen.getPrimaryDisplay();
    const wa = display.workArea;
    return {
      x: Math.round(wa.x + wa.width - CAPSULE_WIDTH - CAPSULE_EDGE_INSET),
      y: Math.round(wa.y + wa.height - CAPSULE_HEIGHT - CAPSULE_EDGE_INSET),
    };
  }

  function ensureCapsuleWindow(position: CapsulePosition | null): BrowserWindow {
    if (capsuleWindow && !capsuleWindow.isDestroyed()) {
      return capsuleWindow;
    }
    const basePos = position ?? defaultCapsulePosition();
    const display = screen.getDisplayNearestPoint({ x: basePos.x, y: basePos.y });
    const clamped = clampToWorkArea(basePos.x, basePos.y, CAPSULE_WIDTH, CAPSULE_HEIGHT, display.workArea);
    const win = new BrowserWindow({
      width: CAPSULE_WIDTH,
      height: CAPSULE_HEIGHT,
      x: clamped.x,
      y: clamped.y,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false,
      show: false,
      hasShadow: false,
      roundedCorners: false,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.setMenu(null);
    win.setAlwaysOnTop(true, "floating");
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.once("closed", () => {
      if (capsuleWindow === win) {
        capsuleWindow = null;
      }
    });
    loadHashRoute(win, "/inbox-capsule");
    capsuleWindow = win;
    return win;
  }

  function positionPopup(win: BrowserWindow, anchor: "cursor" | "capsule") {
    const bounds = win.getBounds();
    if (anchor === "capsule" && capsuleWindow && !capsuleWindow.isDestroyed() && capsuleWindow.isVisible()) {
      const cap = capsuleWindow.getBounds();
      const display = screen.getDisplayMatching(cap);
      const wa = display.workArea;
      const preferredX = cap.x + cap.width - bounds.width;
      const aboveY = cap.y - bounds.height + 16;
      const openAbove = aboveY >= wa.y;
      const preferredY = openAbove ? aboveY : cap.y + cap.height - 16;
      const clamped = clampToWorkArea(preferredX, preferredY, bounds.width, bounds.height, wa);
      lastAlignX = "right";
      lastAlignY = openAbove ? "bottom" : "top";
      win.setPosition(clamped.x, clamped.y, false);
      return;
    }

    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const wa = display.workArea;
    const shadowPad = 20; // Matches p-5 transparent shadow bleed inside popup view.
    const visibleWidth = bounds.width - shadowPad * 2;
    const visibleHeight = bounds.height - shadowPad * 2;
    const spaceRight = wa.x + wa.width - cursor.x;
    const spaceBelow = wa.y + wa.height - cursor.y;
    const openRight = spaceRight >= visibleWidth + 8;
    const openDown = spaceBelow >= visibleHeight + 8 || cursor.y - wa.y < spaceBelow;

    const preferredX = openRight
      ? cursor.x - shadowPad
      : cursor.x - bounds.width + shadowPad;
    const preferredY = openDown
      ? cursor.y - shadowPad
      : cursor.y - bounds.height + shadowPad;
    lastAlignX = openRight ? "left" : "right";
    lastAlignY = openDown ? "top" : "bottom";
    const clamped = clampToWorkArea(preferredX, preferredY, bounds.width, bounds.height, wa);
    win.setPosition(clamped.x, clamped.y, false);
  }

  function hidePopupInternal(immediate: boolean) {
    cancelPendingHide();
    if (!popupWindow || popupWindow.isDestroyed()) {
      popupLogicalOpen = false;
      return;
    }
    if (!popupWindow.isVisible()) {
      popupLogicalOpen = false;
      return;
    }
    if (immediate) {
      popupLogicalOpen = false;
      popupWindow.hide();
      return;
    }
    sendPopupVisibility(false);
    popupHideTimer = setTimeout(() => {
      popupHideTimer = null;
      if (popupWindow && !popupWindow.isDestroyed() && !popupLogicalOpen) {
        popupWindow.hide();
      }
    }, POPUP_HIDE_ANIM_MS);
  }

  return {
    isTrustedSender(sender) {
      return (popupWindow !== null && !popupWindow.isDestroyed() && sender === popupWindow.webContents)
        || (capsuleWindow !== null && !capsuleWindow.isDestroyed() && sender === capsuleWindow.webContents);
    },

    broadcast(channel, payload) {
      for (const win of [popupWindow, capsuleWindow]) {
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(channel, payload);
        }
      }
    },

    warmPopup() {
      if (!app.isReady()) return;
      ensurePopupWindow();
    },

    showPopup(anchor = "cursor") {
      if (!app.isReady()) return;
      cancelPendingHide();
      const win = ensurePopupWindow();
      positionPopup(win, anchor);
      if (!win.isVisible()) {
        win.show();
      }
      win.focus();
      sendPopupVisibility(true);
    },

    hidePopup(immediate = false) {
      hidePopupInternal(immediate);
    },

    togglePopup(anchor = "cursor") {
      if (popupLogicalOpen && popupWindow && !popupWindow.isDestroyed() && popupWindow.isVisible()) {
        hidePopupInternal(false);
      } else {
        this.showPopup(anchor);
      }
    },

    isPopupVisible() {
      return popupLogicalOpen && popupWindow !== null && !popupWindow.isDestroyed() && popupWindow.isVisible();
    },

    resizePopup(height) {
      const clamped = Math.round(Math.min(Math.max(height, POPUP_MIN_HEIGHT), POPUP_MAX_HEIGHT));
      lastPopupHeight = clamped;
      if (popupWindow && !popupWindow.isDestroyed()) {
        const current = popupWindow.getBounds();
        if (Math.abs(current.height - clamped) > 2) {
          popupWindow.setSize(POPUP_WIDTH, clamped, false);
        }
      }
    },

    setCapsuleVisible(visible, position) {
      if (!app.isReady()) return;
      if (!visible) {
        if (capsuleWindow && !capsuleWindow.isDestroyed()) {
          capsuleWindow.hide();
        }
        return;
      }
      const win = ensureCapsuleWindow(position);
      if (position) {
        const display = screen.getDisplayNearestPoint({ x: position.x, y: position.y });
        const clamped = clampToWorkArea(position.x, position.y, CAPSULE_WIDTH, CAPSULE_HEIGHT, display.workArea);
        win.setPosition(clamped.x, clamped.y, false);
      }
      win.showInactive();
    },

    moveCapsule(x, y) {
      if (!capsuleWindow || capsuleWindow.isDestroyed()) return;
      const display = screen.getDisplayNearestPoint({ x, y });
      const clamped = clampToWorkArea(x, y, CAPSULE_WIDTH, CAPSULE_HEIGHT, display.workArea);
      capsuleWindow.setPosition(clamped.x, clamped.y, false);
      if (capsuleSaveTimer) {
        clearTimeout(capsuleSaveTimer);
      }
      capsuleSaveTimer = setTimeout(() => {
        capsuleSaveTimer = null;
        options.onCapsuleMoved(clamped);
      }, 300);
    },

    setTheme(_theme) {
      const osDark = nativeTheme.shouldUseDarkColors;
      this.broadcast("app:osDark", osDark);
    },

    dispose() {
      cancelPendingHide();
      if (capsuleSaveTimer) {
        clearTimeout(capsuleSaveTimer);
        capsuleSaveTimer = null;
      }
      if (popupWindow && !popupWindow.isDestroyed()) {
        popupWindow.destroy();
      }
      if (capsuleWindow && !capsuleWindow.isDestroyed()) {
        capsuleWindow.destroy();
      }
      popupWindow = null;
      capsuleWindow = null;
    },
  };
}
