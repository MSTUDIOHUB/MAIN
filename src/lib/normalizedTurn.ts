// lib/normalizedTurn.ts
// 将不同模型、不同输出格式统一整理成前端可消费的标准结构。

const LEAKED_REASONING_MARKERS = [
  /^thinking\b/i,
  /^thought\b/i,
  /^analysis\b/i,
  /^reasoning\b/i,
  /^思考[:：]?/i,
  /^分析[:：]?/i,
  /^the user said\b/i,
  /^the user asked\b/i,
  /^the user is\b/i,
  /^user said\b/i,
  /^i should respond\b/i,
  /^i should answer\b/i,
  /^i should\b/i,
  /^i'll keep it\b/i,
  /^this is a simple\b/i,
  /^this is a standard\b/i,
  /^respond in (?:the )?same language\b/i,
  /^keep it friendly\b/i,
  /^match the tone\b/i,
  /^final output generation\b/i,
  /^draft response\b/i,
  /^identify language\b/i,
  /^determine response strategy\b/i,
  /\buser has provided\b/i,
  /\bmy plan is\b/i,
  /\bno tool calls are necessary\b/i,
  /\bi should respond\b/i,
  /\bi should answer\b/i,
  /\brespond in chinese\b/i,
  /\bkeep it friendly\b/i,
  /\bfinal output generation\b/i,
  /\bfalls under\b/i,
  /用户.*提供/i,
  /我的计划是/i,
  /不需要调用工具/i,
  /^用户要求我/i,
  /^The user asked me/i,
];

const LEAKED_REASONING_TAIL_MARKERS = [
  /^让我(?:输出|总结|这样做|重新理解|再仔细看|直接执行|开始执行|继续)/i,
  /^但是(?:等等|用户|之前|.*用户说)/i,
  /^不过(?:等等|用户|之前)/i,
  /^我认为(?:最合理|应该|这意味着|为)/i,
  /^实际上[,，]?/i,
  /^用户(?:说|要求|可能是在说)/i,
  /^这似乎意味着/i,
  /^之前的消息说/i,
  /^最合理的解释/i,
  /^but wait\b/i,
  /^the user says?\b/i,
  /^i think\b/i,
  /^actually\b/i,
  /^let me (?:summarize|output|reconsider|think|execute|continue)/i,
];

/**
 * 剥离泄漏到可见正文中的推理段落。
 * 复用 LEAKED_REASONING_MARKERS 和 LEAKED_REASONING_TAIL_MARKERS 的模式，
 * 对 sanitizeAssistantDisplayContent 处理后的文本做二次过滤。
 */
export function stripLeakedReasoning(text: string): string {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);

  if (paragraphs.length === 0) return text;

  // 剥离前导泄漏推理
  const leakedPrefix: string[] = [];
  let firstVisibleIdx = 0;
  for (let i = 0; i < paragraphs.length; i++) {
    const paragraph = paragraphs[i];
    const isReasoning = LEAKED_REASONING_MARKERS.some((pattern) => pattern.test(paragraph));
    if (!isReasoning) {
      firstVisibleIdx = i;
      break;
    }
    leakedPrefix.push(paragraph);
    firstVisibleIdx = i + 1;
  }

  // 如果全部段落都是推理，直接返回空
  if (leakedPrefix.length >= paragraphs.length) return "";

  // 剥离尾部泄漏推理（类似 extractLeakedReasoningTail 的逻辑）
  const remaining = paragraphs.slice(firstVisibleIdx);
  let tailCutIdx = remaining.length;
  for (let i = 0; i < remaining.length; i++) {
    const isTailReasoning = LEAKED_REASONING_TAIL_MARKERS.some((pattern) => pattern.test(remaining[i]));
    if (i > 0 && isTailReasoning) {
      tailCutIdx = i;
      break;
    }
  }

  const visible = remaining.slice(0, tailCutIdx);
  return visible.join("\n\n").trim();
}

// endregion
