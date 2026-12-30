import { gzipSync } from "fflate";

interface Surface {
  name: string;
  rgb: number[];
  metallic: number;
  roughness: number;
  image?: Uint8Array;
}

const encoder = new TextEncoder();
function guid() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
}

// Unity packages are gzipped tar streams. Only short, generated ASCII names
// and normal files are emitted. Never include scripts, paths or project ids
// from the model, the description or the user's current workspace.
function packageFiles(files: Map<string, Uint8Array>) {
  const length = [...files.values()].reduce((n, file) => n + 512 * (1 + Math.ceil(file.length / 512)), 1024);
  if (length > 64 * 1024 * 1024) throw new Error("SCULTA_EXPORT_SIZE");
  const tar = new Uint8Array(length);
  let start = 0;
  for (const [path, file] of files) {
    const put = (index: number, value: string) => tar.set(encoder.encode(value), start + index);
    put(0, path);
    put(100, "0000644"); put(108, "0000000"); put(116, "0000000");
    put(124, file.length.toString(8).padStart(11, "0"));
    put(136, "00000000000");
    put(148, "        0");
    put(257, "ustar\0" + "00");
    const checksum = tar.subarray(start, start + 512).reduce((n, byte) => n + byte, 0);
    put(148, checksum.toString(8).padStart(6, "0") + "\0 ");
    tar.set(file, start + 512);
    start += 512 * (1 + Math.ceil(file.length / 512));
  }
  return gzipSync(tar, { level: 5 });
}

function materialAsset(surface: Surface, texture?: string) {
  const rgb = surface.rgb.slice(0, 3).map(n => (n <= .0031308 ? 12.92 * n : 1.055 * Math.pow(n, 1 / 2.4) - .055).toFixed(6));
  const color = "{r: " + rgb[0] + ", g: " + rgb[1] + ", b: " + rgb[2] + ", a: 1}";
  // The shader reference is URP/Lit in the installed Unity package. All
  // serialization here is data-only, independent of a running Unity Editor.
  return [
    "%YAML 1.1", "%TAG !u! tag:unity3d.com,2011:", "--- !u!21 &2100000", "Material:",
    "  serializedVersion: 8", "  m_Name: " + surface.name,
    "  m_Shader: {fileID: 4800000, guid: 933532a4fcc9baf4fa0491de14d08ed7, type: 3}",
    "  m_LightmapFlags: 4", "  m_CustomRenderQueue: -1", "  stringTagMap: {RenderType: Opaque}",
    "  m_SavedProperties:", "    serializedVersion: 3", ...(texture ? [
      "    m_TexEnvs:", ...["_BaseMap", "_MainTex"].flatMap(key => [
        "    - " + key + ":", "        m_Texture: {fileID: 2800000, guid: " + texture + ", type: 3}",
        "        m_Scale: {x: 1, y: 1}", "        m_Offset: {x: 0, y: 0}",
      ]),
    ] : ["    m_TexEnvs: []"]), "    m_Ints: []",
    "    m_Floats:", "    - _Metallic: " + surface.metallic, "    - _Smoothness: " + (1 - surface.roughness),
    "    m_Colors:", "    - _BaseColor: " + color, "    - _Color: " + color, "",
  ].join("\n");
}

export function unityPackage(dae: Uint8Array, surfaces: Surface[], house: boolean) {
  const files = new Map<string, Uint8Array>();
  const model = guid();
  const name = house ? "Cottage" : "Model";
  const folder = "Assets/MAIN_" + name + "_" + model.slice(0, 8) + "/";
  function add(id: string, filename: string, meta: string, contents: Uint8Array) {
    files.set(id + "/pathname", encoder.encode(folder + filename));
    files.set(id + "/asset.meta", encoder.encode("fileFormatVersion: 2\nguid: " + id + "\n" + meta));
    files.set(id + "/asset", contents);
  }
  const names = surfaces.map(surface => {
    const id = guid();
    const texture = surface.image && guid();
    if (surface.image && texture) {
      add(texture, surface.name + "Map.png", [
        "TextureImporter:", "  serializedVersion: 13", "  externalObjects: {}", "  textureType: 0",
        "  mipmaps:", "    mipMapMode: 0", "    enableMipMap: 1", "    sRGBTexture: 1",
        "  maxTextureSize: 2048", "  textureSettings:", "    serializedVersion: 2", "    filterMode: 2",
        "    wrapU: 1", "    wrapV: 1", "    wrapW: 1", "",
      ].join("\n"), surface.image);
    }
    add(id, surface.name + ".mat", "NativeFormatImporter:\n  externalObjects: {}\n  mainObjectFileID: 2100000\n",
      encoder.encode(materialAsset(surface, texture)));
    return [
      "  - first:", "      type: UnityEngine:Material", "      assembly: UnityEngine.CoreModule", "      name: " + surface.name,
      "    second: {fileID: 2100000, guid: " + id + ", type: 2}",
    ].join("\n");
  });
  add(model, name + ".dae", [
    "ModelImporter:", "  serializedVersion: 24600", "  internalIDToNameTable: []", "  externalObjects:", ...names,
    "  materials:", "    materialImportMode: 2", "    materialLocation: 1",
    "  meshes:", "    globalScale: 1", "    addColliders: 1", "    fileIdsGeneration: 2", "    useFileUnits: 1", "",
  ].join("\n"), dae);
  return packageFiles(files);
}
