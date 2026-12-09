export const multiballRequest = "为当前项目的弹球游戏增加玩法：某些砖块被销毁后会掉落道具，操控平板接到这些道具可以使用，先制作一个生成3个小球的道具";

const dropChance = "所有砖块被销毁后都有相同的 40% 概率掉落道具。";
const ballCount = "保留现有球，只额外生成 2 个小球，共 3 球。";
const loseCondition = "所有球都掉出底部才 Game Over。";
const catchBehavior = "挡板接住道具后立即生效。";

type MultiballQuestion = {
  readonly id: string;
  readonly prompt: string;
  readonly selectionMode: "single" | "multiple" | "text";
  readonly allowText?: boolean;
  readonly options: readonly { readonly id: string; readonly label: string; readonly description?: string }[];
};

/** Use recorded design decisions and identify any other choice in the evidence. */
export function multiballQuestionAnswer(question: MultiballQuestion) {
  const subject = `${question.id} ${question.prompt}`;
  const offered = (pattern: RegExp, exclude?: RegExp) => question.options.findIndex(option => {
    const text = [option.id, option.label, option.description].filter(Boolean).join(" ");
    return pattern.test(text) && !exclude?.test(text);
  });
  const answer = (text: string, index: number) => {
    if (question.selectionMode === "text" || (index < 0 && question.allowText)) return { input: "text" as const, text };
    if (index >= 0) return { input: "option" as const, index, text };
    throw new Error(`The questionnaire cannot accept the recorded decision: ${JSON.stringify(question)}`);
  };
  if (question.id === "result_kind" || /计划.*(?:类型|形式)|产出形式|交付方式/i.test(subject)) {
    return answer("可审批并执行的计划。", offered(/\bexecutable\b|实施计划|可执行/i));
  }
  if (/失败|游戏结束|game.?over|lose|生命|输掉/i.test(subject)) {
    return answer(loseCondition, offered(/(?:所有|全部|最后|all|last)[^；。]*?(?:球|balls?)|(?:球|ball)[^；。]*?(?:全部|都|last)/i,
      /任意|任何|第一个|first ball|any ball/i));
  }
  if (/接住|拾取|生效方式|激活|activate|activation|pickup|catch/i.test(subject)) {
    const immediately = offered(/立即|自动|当场|immediate|automatic/i,
      /不自动|按键才|not automatic|(?:额外(?:生成)?|新增)\s*[3三]|生成\s*[3三]\s*个新球|\b(?:add|spawn)\s+(?:3|three)\s+(?:new|extra)\s+balls?\b/i);
    return answer(immediately < 0 ? catchBehavior + ballCount : catchBehavior, immediately);
  }
  if (/多球|三球|[23]\s*个(?:小)?球|原(?:有)?球|multi.?ball|ball.?(?:count|effect)|split/i.test(subject)) {
    return answer(ballCount, offered(/(?:共|总数|总共|总计|总球数|达到)\s?(?:为\s?)?[3三]|(?:额外|新增|补(?:足|充)|生成)\s?[2两]|\b3\s+(?:balls?\s+)?(?:total|in total)\b|\b(?:add|spawn)\s+(?:two|2)\b/i,
      /(?:额外(?:生成)?|新增)\s?[3三]|(?:共|合计|总计)\s?[4四]|(?:替换|销毁)(?:原|现有)球|replace the original/i));
  }
  const asksWhichBricks = /哪些砖|哪[些类种]|砖块.{0,5}(?:范围|种类|类型)|掉落来源|drop.?(?:bricks?|source|eligib)|brick.?type/i.test(subject);
  if (asksWhichBricks || /掉落|概率|drop|chance|probability/i.test(subject)) {
    const excludesAgreedDrops = /仅|只有|必(?:定|然)|保证掉落|100\s*[%％]|guaranteed|only (?:certain|some|selected)/i;
    const exact = offered(/(?:^|[^\d])(?:40\s*[%％]|0\.40?\b)|\b40 percent\b/i, excludesAgreedDrops);
    if (exact >= 0 || question.allowText || question.selectionMode === "text" || !asksWhichBricks) {
      return answer(dropChance, exact);
    }
    const coversAll = offered(/所有(?:的)?砖|全部砖|每(?:块|个)砖|统一概率|任何砖|\ball bricks\b|\beach brick\b/i,
      /仅|只有|必(?:定|然)|保证掉落|每(?:块|个)砖.{0,10}都掉|guaranteed|\d{1,3}\s*[%％]/i);
    return answer(dropChance, coversAll);
  }
  if (question.selectionMode === "text") {
    return { input: "text" as const, text: [dropChance, ballCount, loseCondition, catchBehavior].join("") };
  }
  const recommended = offered(/推荐|recommended|default/i);
  return { input: "default" as const, index: Math.max(0, recommended), text: "采用推荐的实现或验证方式。" };
}
