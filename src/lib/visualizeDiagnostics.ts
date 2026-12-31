// Messages cross an opaque frame / VM boundary. Keep only bounded identifiers,
// locations and known categories, never project guest text as a system message.
export function describeVisualIssue(reason: string, language: "zh" | "en"): string {
  const [failure, layout] = reason.split("|");
  const box = layout?.match(/^covered:(\d{1,5}):(\d{1,5}):(\d{1,5})$/);
  if (box) {
    const [, width, top, height] = box;
    const note = language === "zh" ? `宽度 ${width}px 时，距顶部 ${top}px 的文字可能被遮挡。`
      : `At ${width}px viewport width, a background covers text at y=${top}px (height ${height}px). Separate content into responsive grid or flex rows and avoid overlapping absolute positioning.`;
    return describeVisualIssue(failure, language) + " " + note;
  }
  const [code, raw, line, field] = reason.split(":");
  const name = /^[\w.-]{1,132}$/.test(raw) ? raw : "?";
  const detail = /^[a-zA-Z_$][\w$]{0,63}$/.test(field) ? " (" + field + ")" : "";
  const zh = language === "zh";
  switch (code) {
    case "timeout": return zh ? "计算超时，已停止预览。请减少每次计算的工作量。" : "Time limit reached. Reduce work per event.";
    case "unavailable": return zh ? "本地预览引擎未能启动。" : "The local preview engine could not start.";
    case "tag": return zh ? `不支持 <${name}> 元素。` : `Unsupported element <${name}>.`;
    case "input": return zh ? `不支持输入框类型 ${name}。` : `Unsupported input type ${name}.`;
    case "attribute": return zh ? `不支持属性 ${name}。` : `Unsupported attribute ${name}.`;
    case "property": return zh ? `${name} 是元素属性，不能写入 style。` : `Use element.${name} instead of element.style.${name} (invalid CSS property).`;
    case "style": return zh ? `无效的样式属性或值（${name}）。` : `Invalid CSS property or value for ${name}.`;
    case "rule": return zh ? `不支持样式规则 @${name}。` : `Unsupported CSS rule @${name}.`;
    case "css": return zh ? "样式只支持本地内容和 url(#id) 引用，不能使用外部资源或转义。" : "Use local CSS and url(#id) references only. No resources or escapes.";
    case "id": return zh ? `ID 重复或无效（${name}），请使用字母开头的唯一 ID。` : `Invalid or duplicate ID (${name}). Use unique IDs starting with a letter.`;
    case "limit": return zh ? `超出预览容量限制（${name}），请简化内容。` : `Preview limit exceeded (${name}). Simplify the fragment.`;
    case "write": return zh ? `无法更新属性 ${name}。` : `Unsupported property update ${name}.`;
    case "script": {
      const type = /^(?:Type|Syntax|Reference|Range|Internal)?Error$/.test(name) ? name : "JavaScript";
      const location = /^\d{1,6}$/.test(line) ? (zh ? `第 ${line} 行` : ` line ${line}`) : "";
      return zh ? `脚本${location}出错，${type}${detail}。请检查元素和可用接口。`
        : `Script${location} failed with ${type}${detail}. Check element references and supported APIs.`;
    }
    case "fence": return zh ? "可视化代码块不完整或格式无效。" : "Incomplete or invalid visual block. Check the closing fence, script tags and native JSON schema.";
    default: return zh ? "预览内容无效，请检查 HTML 结构和动态内容。" : "Invalid preview markup. Check the HTML structure and dynamic updates.";
  }
}
