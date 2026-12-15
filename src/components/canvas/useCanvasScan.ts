import { useEffect, useRef, useState } from "react";

/** Only a deliberate open, creation or rescan issues a read. Restoring a board,
 * editing a filter, quoting a node and dragging it must never read the workspace. */
export function useCanvasScan<T>(
  workspace: string | undefined, id: string, path: string, start: boolean,
  scan: (workspace: string, path: string) => Promise<T>, onData: (snapshot: T) => void, onBusy?: (busy: boolean) => void,
) {
  const [requested, setRequested] = useState(start);
  const [error, setError] = useState("");
  const callbacks = useRef({ onData, onBusy });
  callbacks.current = { onData, onBusy };
  useEffect(() => {
    if (!requested || !workspace) return;
    let current = true;
    setError("");
    callbacks.current.onBusy?.(true);
    void scan(workspace, path).then(data => {
      if (current) callbacks.current.onData(data);
    }, reason => {
      if (current) setError(String(reason));
    }).finally(() => {
      if (current) {
        setRequested(false);
        callbacks.current.onBusy?.(false);
      }
    });
    return () => { current = false; };
  }, [requested, workspace, id, path, scan]);
  return { error, busy: requested && !!workspace, rescan: () => setRequested(true) };
}
