export interface Env {
  REMOTE_ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
  RELAY_INVITE_CODES?: string;
  ALLOW_OPEN_REGISTRATION?: string;
  MAX_PHONES_PER_ROOM?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

export type PushEventKind =
  | "approval_needed"
  | "system_permission"
  | "plan_review"
  | "user_choice"
  | "task_done"
  | "task_failed"
  | "test";

export interface SocketAttachment {
  role: "desktop" | "phone" | "pending_pair";
  phoneId?: string;
  pairReqId?: string;
  authenticated: boolean;
}

export interface PushSubscriptionRecord {
  phone_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  updated_at: number;
}
