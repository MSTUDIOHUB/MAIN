import type { Skill } from "./appTypes";
import { computeStdioCommandDigest, stdioServerUrl, type MCPServer } from "./mcpClient";

export interface ExternalToolPreset {
  id: string;
  serverName: string;
  name: { zh: string; en: string };
  description: { zh: string; en: string };
  category: "3d" | "pixel_art" | "tilemap" | "engine";
  command: string;
  args: string[];
  requiredExecutables: string[];
  envHint?: Record<string, string>;
  setupGuide: { zh: string; en: string };
  docsUrl?: string;
  companionSkill: {
    name: string;
    desc: { zh: string; en: string };
    content: string;
  };
}

export interface BuildMcpServerPresetOverrides {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  approved?: boolean;
}

export const EXTERNAL_TOOL_PRESETS: readonly ExternalToolPreset[] = Object.freeze([
  {
    id: "blender-mcp",
    serverName: "blender-mcp",
    name: {
      zh: "Blender 3D (MCP)",
      en: "Blender 3D (MCP)",
    },
    description: {
      zh: "连接本地 Blender，用于低模建模、PBR 材质制作与 .glb/.gltf 资产导出。",
      en: "Connect to local Blender for low-poly 3D modeling, PBR materials, and .glb/.gltf asset export.",
    },
    category: "3d",
    command: "uvx",
    args: ["blender-mcp"],
    requiredExecutables: ["uvx", "blender"],
    setupGuide: {
      zh: "1. 安装 uv（提供 uvx）与 Blender；2. 在 Blender 中安装并启用 BlenderMCP 插件并启动监听服务；3. 在下方确认命令后批准连接。",
      en: "1. Install uv (providing uvx) and Blender; 2. Install and enable the BlenderMCP addon inside Blender and start its socket server; 3. Review the command below and approve launch.",
    },
    companionSkill: {
      name: "blender-mcp-workflow",
      desc: {
        zh: "Blender MCP 低模资产、Clean Transforms、PBR 材质与 .glb 导出工作流规范。",
        en: "Blender MCP workflow guide for low-poly modeling, clean transforms, PBR materials, and .glb export.",
      },
      content: [
        "# Blender MCP Asset Workflow",
        "",
        "When generating or modifying 3D game assets through `blender-mcp`:",
        "",
        "## 1. Low-Poly Modeling & Topology",
        "- Keep game props and characters within a tight triangle budget (typically 200-3,000 tris for props, 1,500-8,000 tris for characters).",
        "- Prefer clean quads/tris, consistent face normals (recalculate normals outside), and remove stray vertices or hidden interior faces.",
        "- Place the object origin purposefully (e.g. bottom-center at world `(0, 0, 0)` for props/characters that sit on terrain).",
        "",
        "## 2. Clean Transforms & Naming",
        "- Before export, apply Location/Rotation/Scale cleanly (`bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)`) so scale is `(1, 1, 1)`.",
        "- Name meshes, materials, and collections semantically (e.g. `SM_Crate_01`, `M_CrateWood`) instead of `Cube.001`.",
        "",
        "## 3. PBR Materials",
        "- Use `Principled BSDF` materials with explicit Base Color, Roughness, and Metallic values (avoid glossy 0.0 roughness defaults unless reflective).",
        "- Pack or reference textures cleanly and keep material slot counts minimal (1-2 slots per prop where possible).",
        "",
        "## 4. `.glb` Export & Verification",
        "- Export game-ready binaries as `.glb` (glTF Binary) into the project workspace (or specified `outputDir`) with `+Y Up` enabled and modifiers applied.",
        "- After export, verify the output file path and report triangle count, material names, and bounding dimensions.",
      ].join("\n"),
    },
  },
  {
    id: "aseprite-mcp",
    serverName: "aseprite-mcp",
    name: {
      zh: "Aseprite 像素画 (MCP)",
      en: "Aseprite Pixel Art (MCP)",
    },
    description: {
      zh: "连接本地 Aseprite，用于像素精灵绘制、动画帧标签管理以及 PNG + JSON 图集导出。",
      en: "Connect to local Aseprite for pixel sprites, animation tags, and PNG + JSON spritesheet export.",
    },
    category: "pixel_art",
    command: "uvx",
    args: ["aseprite-mcp"],
    requiredExecutables: ["uvx", "aseprite"],
    envHint: { ASEPRITE_MCP_TOOL_PROFILE: "cli", ASEPRITE_PATH: "" },
    setupGuide: {
      zh: "1. 安装 uv（提供 uvx）与 Aseprite；2. 若 aseprite 不在 PATH 中，请填写环境变量 ASEPRITE_PATH 指向可执行文件；3. 审核命令后批准连接。",
      en: "1. Install uv (providing uvx) and Aseprite; 2. If aseprite is not on PATH, set ASEPRITE_PATH to the Aseprite executable; 3. Review the command and approve launch.",
    },
    companionSkill: {
      name: "aseprite-mcp-workflow",
      desc: {
        zh: "Aseprite MCP 像素色板控制、动画 Tag 组织与 JSON + PNG 精灵表导出规范。",
        en: "Aseprite MCP workflow guide for pixel palette discipline, animation tags, and JSON + PNG spritesheet export.",
      },
      content: [
        "# Aseprite MCP Pixel Art Workflow",
        "",
        "When authoring pixel sprites and animations through `aseprite-mcp`:",
        "",
        "## 1. Pixel Palette & Canvas Discipline",
        "- Pick a strict, cohesive color palette (typically 8-32 colors) before drawing and avoid fuzzy anti-aliasing or accidental semi-transparent pixels.",
        "- Match sprite dimensions to the target pixel grid (e.g. `16x16`, `32x32`, `48x48`, `64x64`) with consistent pixel density across entities.",
        "- Keep clear silhouettes, readable value contrast, and dedicated layers (`outline`, `base`, `shading`, `fx`) in `.aseprite` source files.",
        "",
        "## 2. Animation Tags & Timing",
        "- Group animations using explicit Aseprite frame tags (`idle`, `walk`, `run`, `jump`, `attack`, `hurt`) with intentional frame durations in ms.",
        "- Ensure looping cycles (`idle`, `walk`, `run`) start and end seamlessly.",
        "",
        "## 3. JSON + PNG Spritesheet Export",
        "- Export spritesheets with both a packed `.png` image and companion `.json` frame/tag metadata (`hash` or `array` format with frame tags & durations included).",
        "- Write exported `.png` and `.json` artifacts to the requested workspace directory and return both output paths clearly.",
      ].join("\n"),
    },
  },
  {
    id: "tiled-mcp",
    serverName: "tiled-mcp",
    name: {
      zh: "Tiled 地图编辑器 (MCP)",
      en: "Tiled Map Editor (MCP)",
    },
    description: {
      zh: "连接本地 Tiled，用于瓦片地图、图块集配置与 JSON (.tmj/.json) 分层地图导出。",
      en: "Connect to local Tiled for tilemaps, tilesets, and structured JSON (.tmj/.json) layer export.",
    },
    category: "tilemap",
    command: "npx",
    args: ["-y", "tiled-mcp"],
    requiredExecutables: ["npx", "tiled"],
    setupGuide: {
      zh: "1. 安装 Node.js（提供 npx）与 Tiled 地图编辑器；2. 确保节点可访问项目内图块集路径；3. 审核命令后批准连接。",
      en: "1. Install Node.js (providing npx) and Tiled; 2. Ensure tileset asset paths stay relative to the workspace; 3. Review the command and approve launch.",
    },
    companionSkill: {
      name: "tiled-mcp-workflow",
      desc: {
        zh: "Tiled MCP 瓦片地图图层组织、碰撞层约定与 JSON (.tmj/.json) 导出规范。",
        en: "Tiled MCP workflow guide for tilemap layer conventions, collision metadata, and JSON (.tmj/.json) export.",
      },
      content: [
        "# Tiled MCP Tilemap Workflow",
        "",
        "When creating or updating 2D levels through `tiled-mcp`:",
        "",
        "## 1. Layer Organization",
        "- Separate visual and gameplay concerns into predictable named layers: `ground`, `decor`, `walls`, `collision`, and `entities` (Object Layer).",
        "- Use custom properties (`solid: true`, `spawnType`, `triggerId`) consistently so game engines or HTML5 prototypes can parse them directly.",
        "",
        "## 2. Tilemap & JSON Export Conventions",
        "- Keep `tilewidth` and `tileheight` uniform across the map and referenced tilesets.",
        "- Store tileset references using project-relative paths (never user-specific absolute paths inside exported `.tmj`/`.json` files).",
        "- Export JSON tilemaps (`.tmj` or `.json`) alongside any `.tmx` source and return the exported file paths.",
      ].join("\n"),
    },
  },
  {
    id: "godot-mcp",
    serverName: "godot-mcp",
    name: {
      zh: "Godot 引擎 (MCP)",
      en: "Godot Engine (MCP)",
    },
    description: {
      zh: "连接本地 Godot，用于 .tscn 场景编排、GDScript 脚本生成与项目自动化运行。",
      en: "Connect to local Godot for .tscn scene composition, GDScript workflows, and project automation.",
    },
    category: "engine",
    command: "npx",
    args: ["-y", "godot-mcp"],
    requiredExecutables: ["npx", "godot"],
    setupGuide: {
      zh: "1. 安装 Node.js（提供 npx）与 Godot 4.x 可执行文件；2. 确保工作区包含 project.godot；3. 审核命令后批准连接。",
      en: "1. Install Node.js (providing npx) and Godot 4.x; 2. Ensure the workspace contains project.godot; 3. Review the command and approve launch.",
    },
    companionSkill: {
      name: "godot-mcp-workflow",
      desc: {
        zh: "Godot MCP .tscn 场景树结构、Typed GDScript 与 res:// 资源路径规范。",
        en: "Godot MCP workflow guide for .tscn scene hierarchy, typed GDScript, and res:// resource conventions.",
      },
      content: [
        "# Godot MCP `.tscn` & GDScript Workflow",
        "",
        "When building scenes and scripts through `godot-mcp`:",
        "",
        "## 1. `.tscn` Scene Structure",
        "- Use clear PascalCase node names (`Player`, `Sprite2D`, `CollisionShape2D`, `AnimationPlayer`) and focused reusable sub-scenes under `res://scenes/`.",
        "- Always reference assets with `res://` project-relative paths rather than machine-local paths.",
        "",
        "## 2. GDScript Workflows",
        "- Write Godot 4 typed GDScript (`extends CharacterBody2D`, explicit type hints, `@export` parameters, and typed signals).",
        "- Keep per-frame physics in `_physics_process(delta)` and input/UI wiring decoupled via signals.",
        "- Verify scenes or scripts headless when possible and return modified `.tscn` / `.gd` paths cleanly.",
      ].join("\n"),
    },
  },
]);

export function getExternalToolPresetById(id: string): ExternalToolPreset | undefined {
  const target = String(id || "").trim();
  return EXTERNAL_TOOL_PRESETS.find((preset) => preset.id === target);
}

export function buildMcpServerFromPreset(
  preset: ExternalToolPreset,
  overrides?: BuildMcpServerPresetOverrides,
): MCPServer {
  const command = (overrides?.command ?? preset.command).trim();
  const args = overrides?.args
    ? overrides.args.map((arg) => String(arg ?? ""))
    : [...preset.args];

  const mergedEnv: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(preset.envHint ?? {})) {
    const key = rawKey.trim();
    const value = String(rawValue ?? "");
    if (key && value) mergedEnv[key] = value;
  }
  for (const [rawKey, rawValue] of Object.entries(overrides?.env ?? {})) {
    const key = rawKey.trim();
    const value = String(rawValue ?? "");
    if (!key) continue;
    if (value) mergedEnv[key] = value;
    else delete mergedEnv[key];
  }

  const cwd = overrides?.cwd?.trim() || undefined;
  const server: MCPServer = {
    name: preset.serverName,
    type: "stdio",
    url: stdioServerUrl(preset.serverName),
    enabled: true,
    command,
    args,
    ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    ...(cwd ? { cwd } : {}),
    presetId: preset.id,
  };

  if (overrides?.approved === true && command) {
    server.approvedCommandDigest = computeStdioCommandDigest(server);
  }
  return server;
}

export function buildCompanionSkillFromPreset(
  preset: ExternalToolPreset,
  language: "zh" | "en" = "en",
): Omit<Skill, "id" | "active" | "isBuiltIn"> {
  return {
    name: preset.companionSkill.name,
    desc: preset.companionSkill.desc[language] || preset.companionSkill.desc.en,
    content: preset.companionSkill.content,
    type: "instruction",
    allowImplicitInvocation: true,
  };
}
