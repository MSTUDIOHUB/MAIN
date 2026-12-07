import type { SkillCatalogEntry } from "./agentSkills";
import { engineManualFamilyId } from "./engineManualDetails";

export type EngineManualFamilyId = "unity6" | "tuanjie" | "ue6_verse" | "godot";
export type EngineManualPresetId = EngineManualFamilyId | `${"unity" | "godot" | "tuanjie"}-${number}.${number}`;

interface BuiltinEngineSkillSpec {
  readonly presetId: EngineManualPresetId;
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly triggers: readonly string[];
  readonly content: string;
}

const BUILTIN_ENGINE_NAVIGATOR_SKILLS: Record<EngineManualFamilyId, BuiltinEngineSkillSpec> = {
  unity6: {
    presetId: "unity6",
    id: "builtin:engine-manual:unity6-navigator",
    name: "unity6-manual-navigator",
    description: "核对 Unity 项目的 Editor、包版本、API 声明与编译结果。",
    triggers: ["unity", "unity6", "6000", "monobehaviour", "awaitable", "urp", "rendergraph", "csharp"],
    content: `---
name: unity6-manual-navigator
description: 在 Unity 项目中核对引擎和包 API
---

# Unity API 核对

- 用 \`ProjectSettings/ProjectVersion.txt\` 核对 Editor 版本。包 API 优先检查 \`Packages/packages-lock.json\` 中的解析版本和可读取的包声明。
- 需要查陌生 API 时，用 \`knowledge_search\` 搜索一个完整符号，例如 \`Rigidbody.linearVelocity\`。核对命名空间、实际重载、参数、返回值和适用条件。使用与项目匹配的官方正文或本地声明。
- 修改后使用当前授权的 Editor 编译或项目测试。保留编译诊断，按实际结果报告验证状态。
`,
  },
  tuanjie: {
    presetId: "tuanjie",
    id: "builtin:engine-manual:tuanjie-navigator",
    name: "tuanjie-manual-navigator",
    description: "核对团结引擎版本、目标平台、已安装包和 API 声明。",
    triggers: ["团结引擎", "tuanjie", "微信小游戏", "wechatwasm", "openharmony", "鸿蒙", "车机", "hmi"],
    content: `---
name: tuanjie-manual-navigator
description: 在团结引擎项目中核对 API 与平台条件
---

# 团结引擎 API 核对

- 核对项目的团结引擎版本、已安装包和实际编译目标。滚动文档中的声明应再与项目版本比对。
- 用 \`knowledge_search\` 搜索完整 API 符号。涉及微信小游戏、OpenHarmony 或 HMI 时，也要用同版本资料或本地声明核对平台宏与限制。
- 修改后用项目可用的 Editor 编译或测试，按实际结果报告验证状态。
`,
  },
  ue6_verse: {
    presetId: "ue6_verse",
    id: "builtin:engine-manual:ue6-verse-navigator",
    name: "ue6-verse-navigator",
    description: "核对 UEFN Verse 的本地 digest、模块声明和编译结果。",
    triggers: ["verse", "uefn", "creative_device", "decides", "suspends", "transacts"],
    content: `---
name: ue6-verse-navigator
description: 在 UEFN 项目中核对 Verse API
---

# UEFN Verse API 核对

- 优先读取当前项目可访问的 \`*.digest.verse\` 声明。用 \`knowledge_search\` 搜索一个完整模块路径或类型成员，核对模块、签名、效果修饰符和事件类型。
- 将滚动文档与项目的 digest 比对。修改后使用可用的 UEFN Build Verse Code 验证，按实际结果报告验证状态。
`,
  },
  godot: {
    presetId: "godot",
    id: "builtin:engine-manual:godot-navigator",
    name: "godot-manual-navigator",
    description: "核对 Godot 项目版本、GDScript 声明和场景脚本用法。",
    triggers: ["godot", "gdscript", "project.godot", "characterbody2d", "tween"],
    content: `---
name: godot-manual-navigator
description: 在 Godot 项目中核对 GDScript 和引擎 API
---

# Godot GDScript API 核对

- 以 \`project.godot\` 的 \`config/features\` 和可用的 Godot Editor 版本确认目标。读取当前脚本、继承节点和相关场景后再选 API。
- 用 \`knowledge_search\` 查询完整符号，例如 \`Node.create_tween\`、\`@GDScript.preload\` 或 \`@GlobalScope.clampf\`。核对成员种类、参数、返回类型和版本。
- 修改后运行项目已有的 Godot 检查或测试，按实际结果报告验证状态。
`,
  },
};

function stableSkillHash(content: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function getBuiltinEngineNavigatorSkills(
  activePresetIds: readonly string[],
): SkillCatalogEntry[] {
  const seen = new Set<string>();
  const entries: SkillCatalogEntry[] = [];
  for (const rawId of activePresetIds) {
    const presetId = engineManualFamilyId(String(rawId || "").trim().toLowerCase());
    if (!presetId || seen.has(presetId)) {
      continue;
    }
    seen.add(presetId);
    const spec = BUILTIN_ENGINE_NAVIGATOR_SKILLS[presetId];
    entries.push(
      Object.freeze({
        id: spec.id,
        name: spec.name,
        description: spec.description,
        source: "panel" as const,
        content: spec.content,
        entryPath: null,
        basePath: null,
        triggers: Object.freeze([...spec.triggers]),
        version: stableSkillHash(spec.content),
        allowImplicitInvocation: true,
        supportingFiles: Object.freeze([]),
      }),
    );
  }
  return entries;
}
