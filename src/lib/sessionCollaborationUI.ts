export function parseCollaborationCommand(text: string): string | null {
  const match = /^\s*\/(?:协作|collaborate|collab)(?:\s+|$)/iu.exec(text);
  return match ? text.slice(match[0].length).trim() : null;
}

export const memberLabels = {
  applied: ["已写入", "Applied"], review: ["待核对", "To review"], returned: ["已接回", "Taken back"],
  stopped: ["已停止", "Stopped"], stopping: ["停止中", "Stopping"], failed: ["已中断", "Interrupted"],
  approval: ["待确认", "Approval"], paused: ["已暂停", "Paused"], blocked: ["受阻", "Blocked"],
  waiting: ["等待模型", "Queued"], running: ["执行中", "Working"], reported: ["已汇报", "Reported"],
  queued: ["待分派", "Pending"], history: ["记录", "History"],
};

