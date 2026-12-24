/** Output formatting is a transport constraint, never task or tool authority. */
export type ResponseFormatProtocol = "openai_chat" | "openai_responses" | "ollama" | "unsupported";

export function applyStreamResponseFormat(
  body: Record<string, unknown>,
  protocol: ResponseFormatProtocol,
  format?: Record<string, unknown>,
): Record<string, unknown> {
  if (!format || protocol === "unsupported") return body;
  if (protocol === "openai_chat") return { ...body, response_format: format };
  const schema = format.type === "json_schema" && format.json_schema && typeof format.json_schema === "object"
    ? format.json_schema as Record<string, unknown> : null;
  if (protocol === "ollama") return { ...body, format: format.type === "json_object" ? "json" : schema?.schema || format };
  return { ...body, text: { ...(body.text && typeof body.text === "object" ? body.text : {}), format: schema ? { type: "json_schema", ...schema } : format } };
}

/** Retry only a rejected optional field, never a bad schema or output parse. */
export function isUnsupportedStreamResponseFormat(message: string): boolean {
  const text = String(message || "").toLowerCase();
  if (!/^http\s+(?:400|422)\b/.test(text.trim()) ||
    /invalid[_ -]*(?:json[_ -]*)?schema|schema (?:is |was )?(?:invalid|unsupported)|unsupported (?:schema|keyword)|schema validation|\.json_schema|\.schema|\b(?:anyof|oneof|allof|additionalproperties|keyword)\b/.test(text)) return false;
  const field = "(?:[\"']?(?:response_format|text\\.format)[\"']?|[\"']format[\"'])(?![\\w.\\[])";
  const rejectsField = new RegExp(`(?:unsupported|unknown|unrecognized)\\s+(?:(?:request\\s+)?(?:parameter|field|argument)(?:\\s+supplied)?\\s*[:=]?\\s*)?${field}`);
  const fieldRejected = new RegExp(`${field}\\s+(?:(?:parameter|field)\\s+)?(?:(?:is|are)\\s+)?(?:not supported|unsupported|unknown|unrecognized)\\b`);
  const cannotSupportField = new RegExp(`(?:does not|doesn't|cannot)\\s+support\\s+${field}`);
  if (rejectsField.test(text) || fieldRejected.test(text) || cannotSupportField.test(text)) return true;
  try {
    const json = JSON.parse(text.slice(text.indexOf("{")));
    const error = json.error || json;
    return ["response_format", "text.format", "format"].includes(error.param) &&
      ["unsupported_parameter", "unknown_parameter", "unrecognized_parameter", "unsupported_field"].includes(error.code);
  } catch { return false; }
}

/** Retry without optional stream usage reporting when a server rejects stream_options. */
export function isUnsupportedStreamUsageOption(message: string): boolean {
  return isRejectedOptionalStreamField(message, "(?:stream_options(?:\\.include_usage)?|include_usage)", ["stream_options", "stream_options.include_usage", "include_usage"]);
}

export function isUnsupportedPromptProgressOption(message: string): boolean {
  return isRejectedOptionalStreamField(message, "return_progress", ["return_progress"]);
}

export function isUnsupportedThinkingOption(message: string): boolean {
  if (
    isRejectedOptionalStreamField(
      message,
      "(?:thinking(?:\\.type)?|think|reasoning_effort|chat_template_kwargs(?:\\.(?:enable_thinking|reasoning_effort))?|enable_thinking|thinking_budget)",
      ["thinking", "thinking.type", "think", "reasoning_effort", "chat_template_kwargs", "chat_template_kwargs.enable_thinking", "chat_template_kwargs.reasoning_effort", "enable_thinking", "thinking_budget"],
    )
  ) {
    return true;
  }
  const text = String(message || "").toLowerCase();
  return /^http\s+(?:400|422)\b/.test(text.trim()) &&
    /\breasoning_effort\b[^.\r\n]{0,40}\b(?:must be|invalid|not allowed|expected)\b/.test(text);
}

export function isUnsupportedAssistantReasoningOption(message: string): boolean {
  return isRejectedOptionalStreamField(
    message,
    "(?:messages(?:\\[\\d+\\]|\\.\\d+)\\.(?:reasoning_content|reasoning)|reasoning_content|reasoning)",
    ["reasoning_content", "reasoning"],
  );
}

/** Retry Anthropic requests without cache_control / block-array system when a proxy rejects them. */
export function isUnsupportedAnthropicPromptCacheOption(message: string): boolean {
  const text = String(message || "").toLowerCase();
  if (!/^http\s+(?:400|422)\b/.test(text.trim())) return false;
  if (isRejectedOptionalStreamField(message, "(?:cache_control(?:\\.type)?|system(?:\\[\\d+\\])?\\.cache_control)", ["cache_control", "system"])) {
    return true;
  }
  return /\bcache_control\b/.test(text) ||
    (/\bsystem\b/.test(text) && /(?:must be a string|expected (?:a )?string|should be a valid string)/.test(text));
}

export function isUnsupportedJsonSchemaResponseFormat(message: string): boolean {
  const text = String(message || "").toLowerCase();
  if (!/^http\s+(?:400|422)\b/.test(text.trim())) return false;
  if (/invalid[_ -]*(?:json[_ -]*)?schema|schema (?:is |was )?(?:invalid|unsupported)|unsupported (?:schema|keyword)|schema validation|\b(?:anyof|oneof|allof|additionalproperties|keyword)\b/.test(text)) {
    return false;
  }
  if (!text.includes("json_schema") && !text.includes("response_format")) return false;
  return /(?:json_schema[^.\r\n]{0,40}(?:not supported|unsupported|not allowed|invalid)|(?:only|expected|input should be|supported (?:values?|types?))[^.\r\n]{0,50}json_object)/.test(text);
}

function isRejectedOptionalStreamField(message: string, fieldPattern: string, params: readonly string[]): boolean {
  const text = String(message || "").toLowerCase();
  if (!/^http\s+(?:400|422)\b/.test(text.trim())) return false;
  const field = `[\"']?${fieldPattern}[\"']?(?![\\w.\\[])`;
  const rejectsField = new RegExp(`(?:unsupported|unknown|unrecognized|extra\\s+inputs?\\s+(?:are\\s+)?not\\s+permitted)\\s*(?:for\\s+|[:=]?\\s*)?(?:(?:request\\s+)?(?:parameter|field|argument)(?:\\s+supplied)?\\s*[:=]?\\s*)?${field}`);
  const fieldRejected = new RegExp(`${field}\\s+(?:(?:parameter|field)\\s+)?(?:(?:is|are)\\s+)?(?:not supported|unsupported|unknown|unrecognized|not permitted|forbidden)\\b`);
  const cannotSupportField = new RegExp(`(?:does not|doesn't|cannot)\\s+support\\s+${field}`);
  if (rejectsField.test(text) || fieldRejected.test(text) || cannotSupportField.test(text)) return true;
  try {
    const json = JSON.parse(text.slice(text.indexOf("{")));
    const error = json.error || json;
    const unsupported = ["unsupported_parameter", "unknown_parameter", "unrecognized_parameter", "unsupported_field", "extra_forbidden"].includes(error.code);
    return (params.includes(error.param) && unsupported) ||
      (Array.isArray(json.detail) && json.detail.length > 0 && json.detail.every(
        (issue: { type?: string; loc?: unknown[] }) =>
          issue?.type === "extra_forbidden" &&
          Array.isArray(issue.loc) && params.includes(String(issue.loc[issue.loc.length - 1])),
      ));
  } catch { return false; }
}
