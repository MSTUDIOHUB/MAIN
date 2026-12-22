const CACHE_NAME = "main-remote-v2";
const SHELL_ASSETS = ["./", "./index.html", "./manifest.webmanifest", "./icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {})),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith("main-remote-") && k !== CACHE_NAME).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws" || url.pathname === "/health") {
    return;
  }
  if (req.mode === "navigate" || req.headers.get("accept")?.includes("text/html")) {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
          return resp;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match("./index.html"))),
    );
    return;
  }
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((resp) => {
        if (resp.ok && url.origin === self.location.origin) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return resp;
      });
    }),
  );
});

function formatPushCopy(data) {
  const event = data?.event || "";
  if (event === "system_permission") {
    return {
      title: "MAIN 正在等待 Mac 授权",
      body: "请在 Mac 上查看系统弹窗，允许后任务会自动继续。",
    };
  }
  if (event === "approval_needed") {
    const suffix = data?.toolName ? `：${data.toolName}` : "";
    return {
      title: "MAIN 等待工具审批",
      body: `有操作需要你确认${suffix}（点击打开查看详情）`,
    };
  }
  if (event === "plan_review") {
    return {
      title: "MAIN 计划待审阅",
      body: "新的实施计划已提交，点击打开审阅",
    };
  }
  if (event === "user_choice") {
    return {
      title: "MAIN 需要你回答",
      body: "当前任务正在等待你的选择或确认",
    };
  }
  if (event === "task_done") {
    return {
      title: "MAIN 任务已完成",
      body: "点击查看最新结果",
    };
  }
  if (event === "task_failed") {
    return {
      title: "MAIN 任务已中断",
      body: "点击查看原因并处理",
    };
  }
  return {
    title: "MAIN 远程通知",
    body: "收到一条状态提醒（不含代码与命令正文）",
  };
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const copy = formatPushCopy(payload);
  event.waitUntil(
    self.registration.showNotification(copy.title, {
      body: copy.body,
      icon: "./icon-192.png",
      badge: "./icon-192.png",
      tag: `main-remote-${payload?.event || "notice"}-${payload?.seq || 0}`,
      renotify: true,
      data: { url: "./", event: payload?.event || "", seq: payload?.seq || 0 },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  const seq = Number(event.notification.data?.seq);
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          client.postMessage({ type: "main_remote_notification", seq });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(Number.isSafeInteger(seq) && seq > 0 ? `./?notification=${seq}` : "./");
      }
    }),
  );
});
