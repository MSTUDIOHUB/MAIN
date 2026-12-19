import { detectResponseLanguageMismatch } from "./workflowModels";

export function buildRuntimeLanguageDirective(language: "zh" | "en"): string {
  return language === "en"
    ? "Default to English. Follow the user's requested language and format, including for translation. Preserve code, paths and commands."
    : "默认使用简体中文。按用户指定的语言和格式作答，包括翻译任务。代码、路径和命令保持原样。";
}

export function shouldPublishPublicCommentary(
  text: string,
  targetLanguage: "zh" | "en",
): {
  readonly allow: boolean;
  readonly reason: "empty" | "language_mismatch" | null;
  readonly detectedLanguage: "zh" | "en" | null;
  readonly hanCount: number;
  readonly latinWords: number;
} {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    return {
      allow: false,
      reason: "empty",
      detectedLanguage: null,
      hanCount: 0,
      latinWords: 0,
    };
  }
  const check = detectResponseLanguageMismatch({
    text: trimmed,
    targetLanguage,
  });
  return {
    allow: !check.mismatch,
    reason: check.mismatch ? "language_mismatch" : null,
    detectedLanguage: check.detectedLanguage,
    hanCount: check.hanCount,
    latinWords: check.latinWords,
  };
}

export function buildCommentaryLanguageAnchor(targetLanguage: "zh" | "en"): string {
  return targetLanguage === "zh" ? "进展说明默认使用简体中文。" : "Default to English for progress updates.";
}
