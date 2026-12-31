import { type UIEvent, useCallback, useEffect, useRef } from "react";

export function useAutoHideScrollbar() {
  const timersRef = useRef(new Map<HTMLElement, number>());

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const [container, timer] of timers) {
        window.clearTimeout(timer);
        delete container.dataset.scrolling;
      }
      timers.clear();
    };
  }, []);

  return useCallback(({ currentTarget: container }: UIEvent<HTMLElement>) => {
    const timers = timersRef.current;
    const previous = timers.get(container);
    if (previous !== undefined) window.clearTimeout(previous);
    else container.dataset.scrolling = "true";

    timers.set(container, window.setTimeout(() => {
      delete container.dataset.scrolling;
      timers.delete(container);
    }, 900));
  }, []);
}
