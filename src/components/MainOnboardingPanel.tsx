import { useEffect, useRef } from "react";

type Props = {
  language: "zh" | "en";
  themeMode: "light" | "dark" | "black";
  onDismiss: () => void;
};

export default function MainOnboardingPanel({
  language,
  themeMode,
  onDismiss,
}: Props) {
  const dismissButtonRef = useRef<HTMLButtonElement>(null);
  const isEnglish = language === "en";
  const isLightTheme = themeMode === "light";
  const isBlackTheme = themeMode === "black";
  const shellStyle = isLightTheme
    ? {
        borderColor: "var(--accent-subtle-border)",
        background: "radial-gradient(circle at top right, var(--accent-subtle), transparent 58%), linear-gradient(135deg, rgba(255,255,255,0.98), rgba(248,250,252,0.98))",
      }
    : {
        borderColor: "var(--accent-subtle-border)",
        background: isBlackTheme
          ? "radial-gradient(circle at top right, var(--accent-subtle), transparent 54%), linear-gradient(135deg, rgba(0,0,0,0.98), rgba(8,8,12,0.98))"
          : "radial-gradient(circle at top right, var(--accent-subtle), transparent 54%), linear-gradient(135deg, rgba(10,14,12,0.96), rgba(16,18,30,0.96))",
      };
  const dividerStyle = {
    borderColor: isLightTheme ? "rgba(15,23,42,0.08)" : "rgba(255,255,255,0.08)",
  };
  const titleStyle = {
    color: isLightTheme ? "var(--accent-hover)" : "var(--accent-light)",
  };
  const bodyStyle = {
    color: isLightTheme ? "#52525b" : "#b1b1bb",
  };
  const dismissStyle = isLightTheme
    ? {
        borderColor: "var(--accent-subtle-border)",
        backgroundColor: "rgba(255,255,255,0.88)",
        color: "var(--accent-hover)",
      }
    : {
        borderColor: "var(--accent-subtle-border)",
        backgroundColor: "rgba(255,255,255,0.04)",
        color: "var(--accent-light)",
      };
  const cardStyle = isLightTheme
    ? {
        borderColor: "rgba(15,23,42,0.08)",
        backgroundColor: "rgba(255,255,255,0.82)",
      }
    : {
        borderColor: "rgba(255,255,255,0.08)",
        backgroundColor: isBlackTheme ? "rgba(4,4,6,0.9)" : "rgba(11,13,16,0.82)",
      };
  const cardTitleStyle = {
    color: isLightTheme ? "#18181b" : "#f4f4f5",
  };
  const stepLabelStyle = {
    color: isLightTheme ? "var(--accent-hover)" : "var(--accent-light)",
  };

  const copy = isEnglish
    ? {
        title: "MAIN QUICK GUIDE",
        intro: "Describe the outcome naturally. These shortcuts help you add context or choose an explicit workflow when you want one.",
        dismiss: "Close",
        cards: [
          {
            label: "Commands",
            title: "/ Slash commands",
            description: "Type /visualize to add the Visualize tag, then describe your chart or demo. Use /plan to review a plan or /rules to draft AGENTS.md.",
          },
          {
            label: "Context",
            title: "@ Reference files",
            description: "Type @ to reference project files. Choose + → Attach files to add files from your computer.",
          },
          {
            label: "Knowledge",
            title: "# Select reference material",
            description: "Select whole libraries or individual documents with #. MAIN searches the selection for this message; the next message starts without a selection.",
          },
          {
            label: "Skills",
            title: "$ Skill shortcuts",
            description: "Type $ to search Skills currently added and enabled in MAIN. You can also open + → Choose a Skill. Use ↑↓ to choose, Enter / Tab to insert, and Esc to close. Skills from disabled sources are excluded.",
          },
          {
            label: "Workflow",
            title: "Shift + Tab",
            description: "Toggle Plan for a reviewable proposal before implementation. Press it again to return to automatic intent routing.",
          },
          {
            label: "Controls",
            title: "Auto Review & Subagents",
            description: "In projects and global chat, use the shield menu to choose Default, Auto Review or Full Access. In projects, enable Subagents to let MAIN schedule independent work as capacity allows.",
          },
        ],
      }
    : {
        title: "MAIN 使用指南",
        intro: "直接用自然语言说明目标即可；需要补充上下文或明确选择工作流时，可以使用下面这些快捷入口。",
        dismiss: "关闭",
        cards: [
          {
            label: "命令",
            title: "/ 斜杠命令",
            description: "输入 /可视化 或 /visualize 添加「可视化」标签，再描述想要的图表或演示。用 /计划 调查并审阅计划，用 /规则 起草和审阅 AGENTS.md。",
          },
          {
            label: "上下文",
            title: "@ 引用文件",
            description: "输入 @ 可引用项目中的文件。点击「＋ → 添加附件」可添加电脑上的文件。",
          },
          {
            label: "知识库",
            title: "# 选择参考资料",
            description: "输入 # 可多选整库或单篇资料。MAIN 只检索本条消息选择的资料，下一条消息默认不选择资料。",
          },
          {
            label: "技能",
            title: "$ 技能快捷菜单",
            description: "输入 $ 搜索当前已添加且启用的技能，也可点击「＋ → 选择技能」。↑↓ 选择，Enter / Tab 插入，Esc 关闭。已关闭来源的技能不会出现在菜单中。",
          },
          {
            label: "工作流",
            title: "Shift + Tab",
            description: "切换到 Plan，先生成可审阅方案再实施；再次按下可回到自动意图路由。",
          },
          {
            label: "控制",
            title: "自动审查与子智能体",
            description: "项目会话与全局聊天都可点击盾牌选择“默认”“自动审查”或“完全访问”。项目会话开启子智能体后，MAIN 会按可用容量自动分派独立任务。",
          },
        ],
      };

  useEffect(() => {
    dismissButtonRef.current?.focus();
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onDismiss();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [onDismiss]);

  return (
    <section
      id="main-onboarding-panel"
      data-testid="main-onboarding-panel"
      data-theme-mode={themeMode}
      className="mb-3 overflow-hidden rounded-[24px] border"
      style={shellStyle}
      role="region"
      aria-labelledby="main-onboarding-title"
    >
      <div className="flex items-start justify-between gap-3 border-b px-5 py-4" style={dividerStyle}>
        <div>
          <div
            id="main-onboarding-title"
            data-guide-title
            className="text-[16px] font-semibold tracking-[0.08em]"
            style={titleStyle}
          >
            {copy.title}
          </div>
          <div className="mt-1 text-[12px] leading-relaxed" style={bodyStyle}>
            {copy.intro}
          </div>
        </div>
        <button
          ref={dismissButtonRef}
          type="button"
          data-testid="main-onboarding-dismiss"
          onClick={onDismiss}
          className="shrink-0 rounded-full border px-3 py-1 text-[11px] font-medium transition-colors hover:opacity-90"
          style={dismissStyle}
        >
          {copy.dismiss}
        </button>
      </div>

      <div className="grid gap-2 p-4 md:grid-cols-2">
        {copy.cards.map((card) => (
          <div
            key={card.title}
            data-guide-card
            className="rounded-2xl border px-4 py-3"
            style={cardStyle}
          >
            <div className="text-[11px] font-semibold uppercase tracking-[0.18em]" style={stepLabelStyle}>
              {card.label}
            </div>
            <div data-guide-card-title className="mt-1 text-[13px] font-semibold" style={cardTitleStyle}>
              {card.title}
            </div>
            <div className="mt-1 text-[11px] leading-snug" style={bodyStyle}>
              {card.description}
            </div>
          </div>
        ))}
      </div>

    </section>
  );
}
