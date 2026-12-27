import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

function loadModule(source) {
  const file = path.resolve(source);
  const module = { exports: {} };
  const localRequire = createRequire(file);
  const require = (id) => {
    if (id === "@tauri-apps/api/core") {
      return {
        invoke: async () => assert.fail("unexpected direct invoke"),
        isTauri: () => false,
      };
    }
    return localRequire(id);
  };
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  new Function("exports", "module", "require", outputText)(module.exports, module, require);
  return module.exports;
}

const api = loadModule("src/lib/omlxSsdCache.ts");

test("isOmlxLocalProvider matches OMLX case-insensitively and rejects other providers", () => {
  assert.equal(api.isOmlxLocalProvider("OMLX"), true);
  assert.equal(api.isOmlxLocalProvider("omlx"), true);
  assert.equal(api.isOmlxLocalProvider(" OMLX "), true);
  assert.equal(api.isOmlxLocalProvider("Ollama"), false);
  assert.equal(api.isOmlxLocalProvider("LM Studio"), false);
  assert.equal(api.isOmlxLocalProvider(""), false);
  assert.equal(api.isOmlxLocalProvider(undefined), false);
});

test("resolveOmlxServerBaseUrl normalizes supported endpoints and rejects invalid URLs", () => {
  assert.equal(api.resolveOmlxServerBaseUrl("http://127.0.0.1:8000/v1"), "http://127.0.0.1:8000");
  assert.equal(api.resolveOmlxServerBaseUrl("http://127.0.0.1:8000/v1/"), "http://127.0.0.1:8000");
  assert.equal(api.resolveOmlxServerBaseUrl("http://127.0.0.1:8000"), "http://127.0.0.1:8000");
  assert.equal(
    api.resolveOmlxServerBaseUrl("http://127.0.0.1:8000/v1/chat/completions"),
    "http://127.0.0.1:8000",
  );
  assert.equal(
    api.resolveOmlxServerBaseUrl("https://mac.local:8443/proxy/v1/"),
    "https://mac.local:8443/proxy",
  );
  assert.equal(
    api.resolveOmlxServerBaseUrl("http://192.168.1.25:8000/v1/models"),
    "http://192.168.1.25:8000",
  );
  assert.equal(api.resolveOmlxServerBaseUrl(""), null);
  assert.equal(api.resolveOmlxServerBaseUrl("not-a-url"), null);
  assert.equal(api.resolveOmlxServerBaseUrl("ftp://127.0.0.1:8000/v1"), null);
});

test("formatOmlxCacheBytes formats sizes cleanly in base-1024 units", () => {
  assert.equal(api.formatOmlxCacheBytes(0), "0 B");
  assert.equal(api.formatOmlxCacheBytes(-10), "0 B");
  assert.equal(api.formatOmlxCacheBytes(Number.NaN), "0 B");
  assert.equal(api.formatOmlxCacheBytes(512), "512 B");
  assert.equal(api.formatOmlxCacheBytes(1536), "1.5 KB");
  assert.equal(api.formatOmlxCacheBytes(524288000), "500 MB");
  assert.equal(api.formatOmlxCacheBytes(21474836480), "20 GB");
  assert.equal(api.formatOmlxCacheBytes(98784247808), "92 GB");
  assert.equal(api.formatOmlxCacheBytes(13314398617), "12.4 GB");
});

test("parseOmlxSsdCacheStats parses oMLX stats-session.json shape and rejects unrelated payloads", () => {
  const parsed = api.parseOmlxSsdCacheStats({
    active_models: {
      models: [],
      total_active_requests: 2,
      total_waiting_requests: 1,
    },
    runtime_cache: {
      ssd_cache_dir: "/Users/test/.omlx/cache",
      ssd_cache_unavailable: false,
      total_num_files: 128,
      total_size_bytes: 19756849561,
      disk_max_bytes: 98784247808,
    },
  });
  assert.deepEqual(parsed, {
    totalSizeBytes: 19756849561,
    diskMaxBytes: 98784247808,
    totalNumFiles: 128,
    unavailable: false,
    ssdCacheDir: "/Users/test/.omlx/cache",
    activeRequests: 2,
    waitingRequests: 1,
  });

  const unavailable = api.parseOmlxSsdCacheStats({
    runtime_cache: {
      ssd_cache_unavailable: true,
      total_num_files: 0,
      total_size_bytes: 0,
      disk_max_bytes: 0,
    },
  });
  assert.equal(unavailable.unavailable, true);
  assert.equal(unavailable.diskMaxBytes, null);

  assert.equal(api.parseOmlxSsdCacheStats(null), null);
  assert.equal(api.parseOmlxSsdCacheStats({}), null);
  assert.equal(api.parseOmlxSsdCacheStats({ data: [{ id: "model" }] }), null);
  assert.equal(api.parseOmlxSsdCacheStats({ runtime_cache: {} }), null);
});

test("fetchOmlxSsdCacheStats uses Tauri proxy_request_detailed with Accept, Bearer, and 5s timeout", async () => {
  const calls = [];
  const result = await api.fetchOmlxSsdCacheStats(
    { endpoint: "http://127.0.0.1:8000/v1", apiKey: " secret-key " },
    {
      useTauri: true,
      invokeImpl: async (cmd, args) => {
        calls.push({ cmd, args });
        return {
          status: 200,
          ok: true,
          body: JSON.stringify({
            runtime_cache: {
              total_size_bytes: 19756849561,
              disk_max_bytes: 98784247808,
              total_num_files: 42,
            },
            active_models: { total_active_requests: 0, total_waiting_requests: 0 },
          }),
        };
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.stats.totalNumFiles, 42);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "proxy_request_detailed");
  assert.equal(calls[0].args.url, "http://127.0.0.1:8000/admin/api/stats?scope=session");
  assert.equal(calls[0].args.method, "GET");
  assert.equal(calls[0].args.timeoutSecs, 5);
  assert.equal(calls[0].args.headers.Accept, "application/json");
  assert.equal(calls[0].args.headers.Authorization, "Bearer secret-key");
});

test("clearOmlxSsdCache uses POST with 60s timeout and classifies responses properly", async () => {
  const calls = [];
  const okResult = await api.clearOmlxSsdCache(
    { endpoint: "http://127.0.0.1:8000/v1", apiKey: "admin-key" },
    {
      useTauri: true,
      invokeImpl: async (cmd, args) => {
        calls.push({ cmd, args });
        return {
          status: 200,
          ok: true,
          body: JSON.stringify({ status: "ok", total_deleted: 46, distributed_ranks: 0 }),
        };
      },
    },
  );
  assert.deepEqual(okResult, { ok: true, totalDeleted: 46, distributedRanks: 0 });
  assert.equal(calls[0].args.url, "http://127.0.0.1:8000/admin/api/ssd-cache/clear");
  assert.equal(calls[0].args.method, "POST");
  assert.equal(calls[0].args.body, "{}");
  assert.equal(calls[0].args.timeoutSecs, 60);
  assert.equal(calls[0].args.headers["Content-Type"], "application/json");
  assert.equal(calls[0].args.headers.Accept, "application/json");
  assert.equal(calls[0].args.headers.Authorization, "Bearer admin-key");

  const unauth = await api.clearOmlxSsdCache(
    { endpoint: "http://127.0.0.1:8000/v1" },
    {
      useTauri: true,
      invokeImpl: async () => ({ status: 401, ok: false, body: '{"detail":"Unauthorized"}' }),
    },
  );
  assert.equal(unauth.ok, false);
  assert.equal(unauth.kind, "unauthorized");

  const busy = await api.clearOmlxSsdCache(
    { endpoint: "http://127.0.0.1:8000/v1" },
    {
      useTauri: true,
      invokeImpl: async () => ({
        status: 409,
        ok: false,
        body: JSON.stringify({ detail: "Model is busy; wait for active requests to finish" }),
      }),
    },
  );
  assert.equal(busy.ok, false);
  assert.equal(busy.kind, "busy");
  assert.match(busy.detail, /busy/i);

  const unsupported = await api.clearOmlxSsdCache(
    { endpoint: "http://127.0.0.1:8000/v1" },
    {
      useTauri: true,
      invokeImpl: async () => ({ status: 404, ok: false, body: "Not Found" }),
    },
  );
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.kind, "unsupported");

  const nullResponse = await api.clearOmlxSsdCache(
    { endpoint: "http://127.0.0.1:8000/v1" },
    {
      useTauri: true,
      invokeImpl: async () => null,
    },
  );
  assert.equal(nullResponse.ok, false);
  assert.equal(nullResponse.kind, "unreachable");

  const thrown = await api.clearOmlxSsdCache(
    { endpoint: "http://127.0.0.1:8000/v1" },
    {
      useTauri: true,
      invokeImpl: async () => {
        throw new Error("connection refused");
      },
    },
  );
  assert.equal(thrown.ok, false);
  assert.equal(thrown.kind, "unreachable");
});

test("fetchOmlxSsdCacheStats and clearOmlxSsdCache support browser fetch fallback", async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    if (String(url).includes("/admin/api/stats")) {
      return new Response(
        JSON.stringify({
          runtime_cache: {
            total_size_bytes: 0,
            disk_max_bytes: 98784247808,
            total_num_files: 0,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(null, { status: 204 });
  };

  const statsRes = await api.fetchOmlxSsdCacheStats(
    { endpoint: "http://127.0.0.1:8000/v1" },
    { useTauri: false, fetchImpl },
  );
  assert.equal(statsRes.ok, true);
  assert.equal(statsRes.stats.diskMaxBytes, 98784247808);
  assert.equal(fetchCalls[0].init.headers.Authorization, undefined);

  const clearRes = await api.clearOmlxSsdCache(
    { endpoint: "http://127.0.0.1:8000/v1" },
    { useTauri: false, fetchImpl },
  );
  assert.deepEqual(clearRes, { ok: true, totalDeleted: null, distributedRanks: null });
  assert.equal(fetchCalls[1].init.method, "POST");
  assert.equal(fetchCalls[1].init.body, "{}");
});

test("hasTauriRuntime routes through proxy_request_detailed when window.__TAURI_INTERNALS__.invoke exists", async () => {
  const previousWindow = globalThis.window;
  const invokeCalls = [];
  let fetchCalled = false;
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async () => null,
    },
  };
  try {
    const result = await api.fetchOmlxSsdCacheStats(
      { endpoint: "http://127.0.0.1:8000/v1" },
      {
        invokeImpl: async (cmd, args) => {
          invokeCalls.push({ cmd, args });
          return {
            status: 200,
            ok: true,
            body: JSON.stringify({
              runtime_cache: {
                total_size_bytes: 1024,
                disk_max_bytes: 98784247808,
                total_num_files: 1,
              },
            }),
          };
        },
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error("should not fall back to fetch");
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.stats.totalSizeBytes, 1024);
    assert.equal(fetchCalled, false);
    assert.equal(invokeCalls.length, 1);
    assert.equal(invokeCalls[0].cmd, "proxy_request_detailed");
  } finally {
    if (previousWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = previousWindow;
    }
  }
});

test("an HTML proxy reply, malformed response or negative server acknowledgement cannot attest deletion", async () => {
  for (const body of ["", "<html>Sign in</html>", "null", "{}", '{"success":false}', '{"status":"ok","error":"failed"}']) {
    const result = await api.clearOmlxSsdCache({ endpoint: "http://localhost:9000/v1" }, {
      useTauri: true, invokeImpl: async () => ({ status: 200, ok: true, body }),
    });
    assert.equal(result.ok, false, body);
  }
});
