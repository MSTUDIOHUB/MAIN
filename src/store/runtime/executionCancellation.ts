import {
  awaitCanceledTurnTerminalProjection,
  getPendingSessionCancellation,
  type PendingSessionCancellation,
} from "../sessionCancellationBarrier";

export function watchRuntimeV2ExecutionCancellation(
  owner: Pick<PendingSessionCancellation, "sessionKey" | "turnId">,
  signal: AbortSignal,
  get: () => any,
) {
  let cancellationAtAbort: PendingSessionCancellation | undefined;
  const exactPendingCancellation = () => {
    const pending = getPendingSessionCancellation(owner.sessionKey);
    return pending?.turnId === owner.turnId ? pending : undefined;
  };
  // Retain the exact transaction even if its publisher releases the fence
  // while an aborted provider or permission callback is still unwinding.
  const capture = () => { cancellationAtAbort = exactPendingCancellation(); };
  signal.addEventListener("abort", capture, { once: true });
  if (signal.aborted) capture();
  return {
    isPending: () => !!(cancellationAtAbort || exactPendingCancellation()),
    waitForTerminal: async () => signal.aborted && (
      await cancellationAtAbort?.promise.then(result => result.terminalSettled, () => false) ||
      await awaitCanceledTurnTerminalProjection({
        ...owner,
        getProjection: () => {
          const { runtimeEvents, taskFlow } = get();
          return { runtimeEvents: runtimeEvents || [], taskFlow: taskFlow || [] };
        },
      })
    ),
    dispose: () => signal.removeEventListener("abort", capture),
  };
}
