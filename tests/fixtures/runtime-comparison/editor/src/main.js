import { files } from "./files.js";
const editor = document.querySelector("#editor");
const status = document.querySelector("#status");
let currentPath = null;

function newDocument() {
  editor.value = "";
  status.textContent = "New";
}

async function openDocument() {
  currentPath = await files.open();
  editor.value = currentPath ? await files.read(currentPath) : "";
  status.textContent = "Opened";
}

async function saveDocument() {
  const path = await files.saveAs();
  if (path) await files.write(path, editor.value);
  status.textContent = "Saved";
}

for (const [id, action] of Object.entries({
  "new-btn": newDocument,
  "open-btn": openDocument,
  "save-btn": saveDocument,
})) {
  document.getElementById(id)?.addEventListener("click", action);
}
