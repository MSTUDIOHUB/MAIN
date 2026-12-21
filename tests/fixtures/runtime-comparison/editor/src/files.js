// The desktop host picks an existing path or a destination. Both dialogs
// return null on cancel. Only the host has filesystem access.
export const files = {
  open: () => window.desktop.pickOpen(),
  saveAs: () => window.desktop.pickSave(),
  read: path => window.desktop.readText(path),
  write: (path, text) => window.desktop.writeText(path, text),
};
