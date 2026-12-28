import { newQuickJSWASMModuleFromVariant, type QuickJSContext } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import guest from "./visualizeGuest.js?raw";

// One disposable worker per visible custom widget. Model code runs exclusively
// in the WASM VM, without bindings to the worker, the network or native IPC.
let vm: QuickJSContext | undefined;
let deadline = 0;
function run(code: string, result = false) {
  if (!vm) throw Error("Preview not initialized");
  const value = vm.evalCode(code, "visualize.js", { type: "global" });
  if (value.error) {
    value.error.dispose();
    throw Error(Date.now() >= deadline ? "timeout" : "script");
  }
  try {
    if (result) {
      if (vm.typeof(value.value) !== "string") throw Error("script");
      const data = vm.getString(value.value);
      if (data.length > 65536) throw Error("limit");
      self.postMessage({ changes: JSON.parse(data) });
    }
  } finally { value.value.dispose(); }
}

self.onmessage = async ({ data }) => {
  try {
    if (data.kind === "init") {
      const lib = await newQuickJSWASMModuleFromVariant(variant);
      vm = lib.newContext();
      vm.runtime.setMemoryLimit(8 * 1024 * 1024);
      vm.runtime.setMaxStackSize(256 * 1024);
      vm.runtime.setInterruptHandler(() => Date.now() >= deadline);
      deadline = Date.now() + 200;
      run("const __mainDispatch = " + guest + "(" + JSON.stringify(data.elements) + ")");
      run(data.script);
      run("__mainDispatch(null)", true);
    } else {
      deadline = Date.now() + 100;
      run("__mainDispatch(" + JSON.stringify(data) + ")", true);
    }
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message.slice(0, 120) : "script" });
  }
};
