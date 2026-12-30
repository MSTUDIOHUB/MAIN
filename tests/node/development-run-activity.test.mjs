import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

function devServer() {
  const load = createTsModuleLoader({
    vite: { defineConfig: value => value },
    "@vitejs/plugin-react": {default: () => ({})},
    "@tailwindcss/vite": {default: () => ({})},
  });
  const plugin = load("vite.config.ts").desktopRunUpdates();
  const ws = new EventEmitter();
  const server = {ws, environments: {client: {name:"client"}}};
  const client = () => ({socket:new EventEmitter()});
  plugin.configureServer(server);
  const update = plugin.config().server.hotUpdateEnvironments;
  const sent = [];
  return {client, sent, busy: (tab, value) => ws.emit("main:runtime-busy",value,tab),
    patch: file => update(server, async env => sent.push([file,env.name]))};
}

test("desktop hot updates wait for concurrent turns and terminal persistence, then resume without another change",async()=>{
  const server=devServer(), tab=server.client();
  const {observeDevelopmentRuns,duringDevelopmentRun}=createTsModuleLoader()("src/lib/developmentRunActivity.ts");
  const events=[];
  const dispose=observeDevelopmentRuns(busy=>{events.push(busy);server.busy(tab,busy);});
  const terminal=Promise.withResolvers();
  const background=Promise.withResolvers();
  const first=duringDevelopmentRun(async()=>{await terminal.promise;return "committed";});
  const other=duringDevelopmentRun(()=>background.promise);
  const update=server.patch("runtime.ts");
  background.resolve();
  await other;
  assert.deepEqual(server.sent,[]);
  assert.deepEqual(events,[true]);
  terminal.resolve();
  assert.equal(await first,"committed");
  await update;
  assert.deepEqual(events,[true,false]);
  assert.deepEqual(server.sent,[["runtime.ts","client"]]);
  await assert.rejects(duringDevelopmentRun(async()=>{throw new Error("rejected");}),/rejected/);
  assert.deepEqual(events,[true,false,true,false]);
  dispose();
  await duringDevelopmentRun(async()=>42);
  assert.equal(events.length,4);
});

test("disconnect releases only the corresponding desktop window and an unavailable observer never breaks execution",async()=>{
  const server=devServer(), a=server.client(), b=server.client();
  server.busy(a,true); server.busy(b,true);
  const update=server.patch("store.ts");
  a.socket.emit("close");
  await Promise.resolve();
  assert.deepEqual(server.sent,[]);
  server.busy(b,false);
  await update;
  await server.patch("view.ts");
  assert.equal(server.sent.length,2);
  const {observeDevelopmentRuns,duringDevelopmentRun}=createTsModuleLoader()("src/lib/developmentRunActivity.ts");
  const dispose=observeDevelopmentRuns(()=>{throw new Error("websocket disconnected");});
  assert.equal(await duringDevelopmentRun(async()=>42),42);
  dispose();
});
