import { RemoteMessageTooLarge, splitRemotePayload } from "./framing";
import { buildRemoteSnapshot, diffSnapshots, type RemoteProjectableState } from "./projector";
import type { RemoteAppDesktopToPhone, RemoteSnapshotPayload } from "./protocol";

// One stream per phone. Serialize complete messages, including all their
// fragments. A queued send is not a successful publication.
export class RemoteStream {
  private tail = Promise.resolve();
  private last?: RemoteSnapshotPayload;
  private generation = 0;

  constructor(private readonly deliver: (payload: RemoteAppDesktopToPhone) => Promise<number>) {}

  invalidate() {
    this.generation++;
    this.last = undefined;
  }

  private enqueue(operation: (active: () => boolean) => Promise<boolean>) {
    const token = this.generation;
    const current = () => this.generation === token;
    const pending = this.tail.then(() => current() && operation(current));
    this.tail = pending.then(() => {}, () => {});
    return pending;
  }

  private async write(message: RemoteAppDesktopToPhone, active: () => boolean) {
    for (const frame of splitRemotePayload(message)) {
      if (!active() || !(await this.deliver(frame))) return false;
    }
    return active();
  }

  send(message: RemoteAppDesktopToPhone, authorized: () => boolean = () => true) {
    return this.enqueue(active => this.write(message, () => active() && authorized()));
  }

  publish(read: () => RemoteProjectableState, force = false,
    authorized: (state: RemoteProjectableState) => boolean = () => true) {
    return this.enqueue(async active => {
      const prev = this.last;
      const state = read();
      const valid = () => active() && authorized(state);
      const next = buildRemoteSnapshot(state, (prev?.seq ?? 0) + 1);
      const sameSession = prev && prev.activeSessionKey === next.activeSessionKey &&
        prev.sessionTarget?.sessionEpoch === next.sessionTarget?.sessionEpoch;
      const payload = sameSession && !force ? diffSnapshots(prev, next) : next;
      if (payload === null) return true;
      try {
        if (!await this.write(payload, valid)) return false;
      } catch (error) {
        if (!(error instanceof RemoteMessageTooLarge)) throw error;
        // A single outsize decision must not leave an older version actionable
        // or make an offline page retry an impossible snapshot forever.
        next.activeActionRequest = null;
        next.pendingRunDecision = null;
        next.capsule = null;
        next.autoReview = null;
        next.composerPreferences = null;
        next.reasoningControls = null;
        next.subagents = null;
        next.planArtifacts = [];
        next.blocks = [];
        next.pendingWarning = next.language === "en"
          ? "Content exceeds the sync limit. Review this session on the computer."
          : "当前内容超出同步上限，请在电脑端核对该会话。";
        if (!await this.write(next, valid)) return false;
      }
      this.last = next;
      return true;
    });
  }
}
