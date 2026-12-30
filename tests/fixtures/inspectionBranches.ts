// Preserve the recorded checklist edges, overlap, directory boundaries and
// first-read batches without carrying a user's workspace or file contents.
export function inspectionBranches(command = "pnpm typecheck") {
  const view = "modules/view/src", ui = "apps/client/src", schema = "modules/types/src";
  const type = schema + "/index.cjs", theme = view + "/theme.cjs";
  const entry = view + "/index.cjs", main = view + "/text/main.cjs", render = "modules/view/render.cjs";
  const shared = view + "/text/shared.cjs", word = view + "/text/word.cjs", caption = view + "/text/caption.cjs";
  const sentence = view + "/text/sentence.cjs", wide = view + "/layout/wide.cjs", tall = view + "/layout/tall.cjs";
  const panel = ui + "/components/panel.cjs", store = ui + "/store/state.cjs", mock = ui + "/data/mock.cjs";
  const change = (id: string, title: string, targets: string[], dependency = "sources") =>
    ({ id, title, targets, depends_on: [dependency], status: "pending", kind: "change" });
  const tasks = [
    { id: "sources", title: "复核源码", kind: "inspect", directories: [view, ui, schema], status: "in_progress" },
    change("colors", "修复配色", [wide, tall, shared, word, caption]),
    change("punctuation", "修复标点", [shared, sentence]),
    change("types", "扩展样式类型", [type]),
    change("layout", "支持不同画幅", [entry, main, render], "types"),
    change("panel", "调整面板层级", [panel, store, mock], "types"),
    { id: "check", title: "验证修改", kind: "verify", command, status: "pending",
      depends_on: ["colors", "punctuation", "layout", "panel"] },
  ];
  const batches = [[type, theme], [entry, main, shared], [word, caption, sentence, wide, tall],
    [panel, store], [render], [mock]];
  const files = [...new Set(tasks.flatMap(task => "targets" in task ? task.targets : []))];
  return { tasks, batches, files, shared, type, sentence, panel };
}
