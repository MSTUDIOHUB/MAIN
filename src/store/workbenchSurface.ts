/** Only view transitions are owned by React. Store actions, authorization
 * and persistence stay available without rendering a desktop component. */
interface WorkbenchSurface {
  select: (workspace: string, sessionId: number) => Promise<void>;
  show: (panel: "main" | "canvas" | "knowledge") => boolean;
}

let current: WorkbenchSurface | undefined;
export function bindWorkbenchSurface(surface: WorkbenchSurface) {
  current = surface;
  return () => { if (current === surface) current = undefined; };
}
export const workbenchSurface = () => current;
