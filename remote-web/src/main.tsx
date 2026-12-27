import React from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App";
import { isDirectLan } from "./transport";
import { applyInitialMobileTheme } from "./useTheme";

applyInitialMobileTheme();

if (!isDirectLan && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

const root = createRoot(document.getElementById("root")!);
if (isDirectLan && !window.crypto?.subtle) {
  history.replaceState(null, "", location.pathname);
  root.render(<main className="empty-state">
    <h1>无法启用加密连接</h1>
    <p>请在支持 HTTPS 和 Web Crypto 的系统浏览器中打开配对链接。无法核对证书时，请改用可信的云中继。</p>
  </main>);
} else {
  root.render(<React.StrictMode><App /></React.StrictMode>);
}
