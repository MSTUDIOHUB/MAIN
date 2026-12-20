export type EngineManualFamilyId = "unity6" | "tuanjie" | "ue6_verse" | "godot";
export type EngineManualPresetId = EngineManualFamilyId | `${"unity" | "godot" | "tuanjie"}-${number}.${number}`;

type EngineManualDetails = { zh: string; en: string; example: string; logo: string };

const engineManualDetails: Readonly<Record<EngineManualFamilyId, EngineManualDetails>> = {
  unity6: { zh: "Unity 6", en: "Unity 6", example: "Physics.Raycast", logo: "/engine-logos/unity.svg" },
  tuanjie: { zh: "团结引擎", en: "Tuanjie", example: "Transform.position", logo: "/engine-logos/tuanjie.png" },
  ue6_verse: { zh: "UEFN / Verse", en: "UEFN / Verse", example: "creative_device", logo: "/engine-logos/unreal.png" },
  godot: { zh: "Godot / GDScript", en: "Godot / GDScript", example: "CharacterBody2D.move_and_slide", logo: "/engine-logos/godot.svg" },
};

export function engineManualPresetId(value: string): EngineManualPresetId | null {
  return engineManualFamilyId(value) ? value as EngineManualPresetId : null;
}

export function unityManualVersion(value: string): string | null {
  if (value === "unity6") return "6000.0";
  const version = /^unity-([6-9]\d{3}\.(?:0|[1-9]\d{0,2}))$/.exec(value)?.[1];
  return version && version !== "6000.0" ? version : null;
}

function godotManualVersion(value: string): string | null {
  if (value === "godot") return "4.7";
  const version = /^godot-(4\.(?:0|[1-9]\d?))$/.exec(value)?.[1];
  return version && version !== "4.7" ? version : null;
}

function tuanjieManualVersion(value: string): string | null {
  return /^tuanjie-([1-9]\d?\.(?:0|[1-9]\d?))$/.exec(value)?.[1] ?? null;
}

export function engineManualVersion(value: string): string | null {
  return unityManualVersion(value) ?? godotManualVersion(value) ?? tuanjieManualVersion(value);
}

export function engineManualFamilyId(value: string): EngineManualFamilyId | null {
  if (unityManualVersion(value)) return "unity6";
  if (godotManualVersion(value)) return "godot";
  if (tuanjieManualVersion(value)) return "tuanjie";
  return Object.prototype.hasOwnProperty.call(engineManualDetails, value) ? value as EngineManualFamilyId : null;
}

export function getEngineManualDetails(value: string): EngineManualDetails | undefined {
  const family = engineManualFamilyId(value);
  return family ? engineManualDetails[family] : undefined;
}

export function isEngineManualIndexed(base: {
  indexRevision: string;
  sourceCount: number;
  tocEntryCount?: number;
  officialPageCount?: number;
}): boolean {
  return Boolean(base.indexRevision) && ((base.tocEntryCount ?? 0) > 0 || (base.officialPageCount ?? base.sourceCount) > 0);
}
