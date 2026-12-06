export function formatWebResearchLocalDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function getWebResearchTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  } catch {
    return "local";
  }
}

export function buildWebResearchDateContext(language: "zh" | "en", date: Date = new Date()): string {
  const localDate = formatWebResearchLocalDate(date);
  const year = localDate.slice(0, 4);
  const timeZone = getWebResearchTimeZone();
  if (language === "en") {
    return `Current local date for web research: ${localDate} (${timeZone}). Interpret "today", "current", "latest", and "recent" relative to this date, not the model training cutoff. For latest version/release searches, include ${year} or ${localDate} in the query and verify official sources before concluding.`;
  }
  return `网络搜索日期锚点：当前本地日期为 ${localDate}（${timeZone}）。把“今天、当前、最新、最近”都按这个日期理解，不要按模型训练截止日期或旧年份理解。搜索最新版本/发布信息时，优先在 query 中加入 ${year} 或 ${localDate}，并用官方来源核验后再下结论。`;
}
