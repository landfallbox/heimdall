/// <reference types="vite/client" />
import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { InboxPopupView } from "./pages/inbox-popup-view.tsx";
import { InboxCapsuleView } from "./pages/inbox-capsule-view.tsx";
import { initTheme, readInitialOsDarkFromUrl, readInitialThemeFromUrl } from "./theme.ts";
import { initUiScale, readInitialEffectiveScaleFromUrl, readInitialUiScaleFromUrl } from "./ui-scale.ts";
import "./index.css";

initTheme(readInitialThemeFromUrl(), readInitialOsDarkFromUrl());
initUiScale(readInitialUiScaleFromUrl(), readInitialEffectiveScaleFromUrl());

const hashRoute = window.location.hash;
const isInboxOverlay = hashRoute === "#/inbox-popup" || hashRoute === "#/inbox-capsule";

// Electron 环境（preload 注入了 __heimdallPreload 标记）启用无边框外壳样式：
// 半透明底壳、系统材质透出、窗口拖拽区。浏览器中保持普通页面布局。
if (isInboxOverlay) {
  document.documentElement.classList.add("inbox-overlay");
} else if ((window.heimdall as { __heimdallPreload?: boolean } | undefined)?.__heimdallPreload) {
  document.documentElement.classList.add("electron-shell");
  if (/Mac/i.test(navigator.platform)) {
    document.documentElement.classList.add("platform-mac");
  }
}

const container = document.getElementById("root");
if (!container) {
  throw new Error("Root container is missing.");
}

const root = createRoot(container);

const render = () => {
  const view = hashRoute === "#/inbox-popup"
    ? <InboxPopupView />
    : hashRoute === "#/inbox-capsule"
      ? <InboxCapsuleView />
      : <App />;
  root.render(
    <React.StrictMode>
      {view}
    </React.StrictMode>,
  );
};

if (import.meta.env.DEV) {
  // In a plain browser there is no Electron preload bridge; install the
  // in-memory mock before the app reads window.heimdall. The module is a
  // no-op inside Electron, and this branch is removed from production builds.
  void import("./mock-desktop-api.ts").then(render);
} else {
  render();
}
