import { readScene } from "./scultaScene";
import { unityPackage } from "./scultaUnityPackage";

/** Export the in-memory Sculta GLB as a self-contained Unity model. Unity
 * imports the raw positions in the WASM DAE exporter as metres even for an
 * explicit mm asset. glTF has the desired Y-up metres, normals, per-primitive
 * materials and UVs. No external assets, arbitrary XML or user names enter here. */
const number = (value: number) => String(Math.round(value * 1e7) / 1e7);
const label = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48) || "Model";
export function unityModel(bytes: Uint8Array, minY: number, pack = false): Uint8Array {
  const { gltf, array, image } = readScene(bytes);
  const effects: string[] = [], materials: string[] = [], geometries: string[] = [], nodes: string[] = [];
  const palette = gltf.materials ?? [];
  const surfaces = [];
  const used = new Set(gltf.meshes.flatMap(mesh => mesh.primitives.map(p => p.material ?? palette.length)));
  for (let i = 0; i <= palette.length; i++) {
    if (!used.has(i)) continue;
    const material = palette[i];
    const base = material ? label(material.name) : "Default";
    const name = palette.some((m, j) => j < i && label(m.name) === base) ? base + "_" + i : base;
    const color = material?.pbrMetallicRoughness.baseColorFactor ?? [.32, .45, .61, 1];
    const map = material?.pbrMetallicRoughness.baseColorTexture;
    surfaces.push({ name, rgb: color, image: pack && map ? image(map.index) : undefined, metallic: material?.pbrMetallicRoughness.metallicFactor ?? 0,
      roughness: material?.pbrMetallicRoughness.roughnessFactor ?? .62 });
    effects.push('<effect id="effect' + i + '"><profile_COMMON><technique sid="common"><lambert><diffuse><color>' +
      color.map(number).join(" ") + '</color></diffuse></lambert></technique></profile_COMMON></effect>');
    materials.push('<material name="' + name + '" id="mat' + i + '"><instance_effect url="#effect' + i + '"/></material>');
  }
  for (const node of gltf.nodes) {
    if (node.translation || node.matrix || node.rotation || node.scale) throw new Error("SCULTA_LAYOUT");
    const name = label(node.name);
    const instances: string[] = [];
    for (const primitive of gltf.meshes[node.mesh].primitives) {
      const { POSITION, NORMAL, TEXCOORD_0 } = primitive.attributes;
      const id = "model" + geometries.length;
      const material = "mat" + (primitive.material ?? palette.length);
      const indices = array(primitive.indices, 1);
      const inputs = [
        { ref: POSITION, tag: "position", axes: "XYZ", semantic: "VERTEX" },
        { ref: NORMAL, tag: "normal", axes: "XYZ", semantic: "NORMAL" },
        ...(TEXCOORD_0 === undefined ? [] : [{ ref: TEXCOORD_0, tag: "uv", axes: "ST", semantic: "TEXCOORD" }]),
      ];
      const sources = inputs.map(({ ref, tag, axes }) => {
        const values = array(ref, axes.length);
        const key = id + tag;
        const params = axes.split("").map(axis => '<param name="' + axis + '" type="float"/>').join("");
        const data = Array.from(values, (v, index) => number(tag === "position" && index % 3 === 1 ? v - minY :
          tag === "uv" && index % 2 === 1 ? 1 - v : v)).join(" ");
        return '<source id="' + key + '"><float_array id="' + key + 'Data" count="' + values.length + '">' + data +
          '</float_array><technique_common><accessor source="#' + key + 'Data" count="' + (values.length / axes.length) +
          '" stride="' + axes.length + '">' + params + '</accessor></technique_common></source>';
      }).join("");
      const links = inputs.map(({ tag, semantic }) =>
        '<input semantic="' + semantic + '" source="#' + id + (tag === "position" ? "vertices" : tag) +
        '" offset="0"' + (semantic === "TEXCOORD" ? ' set="0"' : '') + '/>').join("");
      geometries.push('<geometry id="' + id + '" name="' + name + '"><mesh>' + sources +
        '<vertices id="' + id + 'vertices"><input semantic="POSITION" source="#' + id + 'position"/></vertices>' +
        '<triangles material="' + material + '" count="' + (indices.length / 3) + '">' + links +
        '<p>' + indices.join(" ") + '</p></triangles></mesh></geometry>');
      instances.push('<instance_geometry url="#' + id + '"><bind_material><technique_common><instance_material symbol="' +
        material + '" target="#' + material + '"/></technique_common></bind_material></instance_geometry>');
    }
    nodes.push('<node id="part' + nodes.length + '" name="' + name + '">' + instances.join("") + '</node>');
  }
  const dae = new TextEncoder().encode([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">',
    '<asset><contributor><authoring_tool>MAIN Canvas</authoring_tool></contributor><unit name="meter" meter="1"/><up_axis>Y_UP</up_axis></asset>',
    '<library_effects>' + effects.join("") + '</library_effects>',
    '<library_materials>' + materials.join("") + '</library_materials>',
    '<library_geometries>' + geometries.join("") + '</library_geometries>',
    '<library_visual_scenes><visual_scene id="Scene" name="Scene">' + nodes.join("") + '</visual_scene></library_visual_scenes>',
    '<scene><instance_visual_scene url="#Scene"/></scene></COLLADA>',
  ].join("\n"));
  return pack ? unityPackage(dae, surfaces, gltf.nodes.some(n => n.name === "Walls")) : dae;
}
