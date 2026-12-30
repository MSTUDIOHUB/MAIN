// Only the desktop development entry point installs this observer. It owns
// no session state and cannot cancel, resume or authorize a workflow.
let observer: ((busy: boolean) => void) | undefined;
let active = 0;

export function observeDevelopmentRuns(notify: (busy: boolean) => void) {
  observer = notify;
  return () => { if (observer === notify) observer = undefined; };
}

function publish(busy: boolean) {
  try { observer?.(busy); } catch { /* A disconnected dev server cannot fail a turn. */ }
}

export function duringDevelopmentRun<T>(start: () => Promise<T>): Promise<T> {
  if (!observer) return start();
  if (++active === 1) publish(true);
  const release = () => { if (--active === 0) publish(false); };
  try {
    return start().finally(release);
  } catch (error) {
    release();
    throw error;
  }
}
