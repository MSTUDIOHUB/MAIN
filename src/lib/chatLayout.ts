import type { AppConfig } from "./appTypes";

export const MIN_CHAT_WIDTH_PERCENT = 30;
export const AUTO_CHAT_WIDTH_PERCENT = 75;

export function normalizeChatWidth(value: unknown): AppConfig["chatWidth"] {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(100, Math.max(MIN_CHAT_WIDTH_PERCENT, Math.round(value)))
    : "auto";
}
