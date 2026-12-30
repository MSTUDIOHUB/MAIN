// The house stages build ordinary Sculta solids. The floor is at the origin,
// +Z is up and the entry looks toward -Y (glTF +Z). All dimensions are mm.
type Dimensions = Record<string, number>;
export interface Building {
  room: Dimensions;
  facade?: Dimensions;
  roof?: Dimensions;
  photographed?: boolean;
}
export interface ModelPart { name: string; role: string }

export function finish(hex: string, name: string, metallic = 0, roughness = .72) {
  // The Sculta material operator takes sRGB and writes linear RGB to glTF.
  const color = [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(6));
  return ' | mat("' + name + '",color=(' + color.join(",") + '),metallic=' + metallic + ',roughness=' + roughness + ')';
}

const box = (x: number, y: number, z: number, cx: number, cy: number, cz: number) =>
  'box(' + [x, y, z].join(",") + ') | move(' + [cx, cy, cz].join(",") + ')';

const floor = 80;
export function roomSolid(p: Dimensions, color: string) {
  const { buildingWidth: w, buildingDepth: d, wallHeight: h, wallThickness: t } = p;
  const outside = box(w, d, h, 0, 0, h / 2);
  const inside = box(w - 2 * t, d - 2 * t, h, 0, 0, h / 2 + floor);
  return outside + ' | cut(' + inside + ')' + finish(color, "Plaster");
}

export function photographedRoom(p: Dimensions, color: string, zh: boolean) {
  const { entryWidth: door, doorHeight: high, entryCenter: position, buildingWidth: w,
    buildingDepth: d, wallHeight: h, wallThickness: t } = p;
  const solid = roomSolid(p, color);
  if (!door) return solid;
  const x = w * (position / 100 - .5);
  if (door < 100 || Math.abs(x) + door / 2 > w / 2 - t - 10 || floor + high > h - 50) {
    throw new Error(zh ? "门洞应位于正面墙内。请调整门宽、门中心或高度。" :
      "Keep the doorway within the front wall. Adjust its position, width or height.");
  }
  return solid + ' | cut(' + box(door, t + 100, high + 1, x, -(d - t) / 2, floor + (high - 1) / 2) + ')';
}

export function checkBuilding(stage: "facade" | "roof", room: Building | undefined, p: Dimensions, zh: boolean) {
  if (!room || room.roof || (stage === "facade" && room.facade)) return zh ?
    (stage === "facade" ? "请直接连接「墙体与地板」。" : "请连接「墙体与地板」或「门洞与窗户」。") :
    (stage === "facade" ? "Connect directly to Room." : "Connect to Room or Door & windows.");
  if (stage === "roof") return;
  const { buildingWidth: w, buildingDepth: d, wallHeight: h, wallThickness: t } = room.room;
  const { doorWidth: dw, doorHeight: dh, windowWidth: ww, windowHeight: wh, sillHeight: sh } = p;
  if (floor + Math.max(dh, sh + wh) > h - 240) return zh ?
    "门窗过高。请降低门高、窗高或窗台，或增加墙高。" : "Lower the door, window or sill, or increase wall height.";
  if (dw + ww + 460 > w * .56 || ww + 2 * (t + 140) > Math.min(w * .44, d)) return zh ?
    "门窗过宽。请减小门窗宽度，或增加房宽和进深。" : "Reduce door or window width, or enlarge the room.";
}

// Group disconnected trims of one finish in a single mesh, keeping each
// material editable as an independent child in the game engine.
export function buildHouseStage(stage: "facade" | "roof", building: Building, p: Dimensions,
  source: string, name: string, color: string, lines: string[]) {
  const { buildingWidth: w, buildingDepth: d, wallHeight: h, wallThickness: t } = building.room;
  const parts: ModelPart[] = [];
  const add = (role: string, pieces: string[], material: string) => {
    const variable = name + "_" + role;
    const expression = pieces.map((part, i) => i ? " | add(" + part + ")" : part).join("");
    lines.push(variable + " = " + expression + material);
    parts.push({ name: variable, role });
  };
  const timber = finish(color, "Timber");
  if (stage === "facade") {
    const { doorWidth: dw, doorHeight: dh, windowWidth: ww, windowHeight: wh, sillHeight: sh } = p;
    const door = box(dw, t + 100, dh + 1, 0, -(d - t) / 2, floor + (dh - 1) / 2);
    const z = floor + sh + wh / 2;
    const offset = w * .28;
    const windows = [
      box(ww, d + 240, wh, -offset, 0, z),
      box(ww, d + 240, wh, offset, 0, z),
      box(w + 240, ww, wh, 0, 0, z),
    ];
    lines.push(name + " = " + source + [door, ...windows].map(cut => " | cut(" + cut + ")").join(""));
    const posts: string[] = [], frames: string[] = [], glass: string[] = [], bars: string[] = [];
    const window = (x: number, y: number, side: boolean, sign: number) => {
      const part = (width: number, thickness: number, height: number, dx: number, dy: number, dz: number) =>
        side ? box(thickness, width, height, x + sign * dy, y + dx, z + dz)
          : box(width, thickness, height, x + dx, y + sign * dy, z + dz);
      const edge = 90;
      frames.push(part(ww + edge * 2, 115, wh + edge * 2, 0, 20, 0) +
        " | cut(" + part(ww, 200, wh, 0, 20, 0) + ")");
      glass.push(part(ww, 24, wh, 0, -t / 2, 0));
      bars.push(part(ww, 44, 48, 0, 15, 0) + " | add(" + part(48, 44, wh, 0, 15, 0) + ")");
    };
    for (const sign of [-1, 1]) {
      for (const end of [-1, 1]) {
        posts.push(box(160, 160, h, sign * (w / 2 - 30), end * (d / 2 - 30), h / 2));
        window(sign * offset, end * d / 2, false, end);
      }
      window(sign * w / 2, 0, true, sign);
    }
    add("Posts", posts, timber);
    add("Doorway", [box(dw + 260, 150, dh + 130, 0, -d / 2 - 36, floor + (dh + 130) / 2)
      + " | cut(" + box(dw, 250, dh + 10, 0, -d / 2 - 36, floor + (dh - 10) / 2) + ")"], timber);
    add("Frames", frames, timber);
    add("Mullions", bars, finish("#f2dfb9", "Trim"));
    add("Panes", glass, finish("#356578", "Window", .24, .21));
    add("Threshold", [box(dw + 500, 340, floor, 0, -d / 2 - 170, floor / 2)], finish("#a69583", "Stone"));
  } else {
    const { roofRise: rise, overhang: e, roofThickness: r } = p;
    const a = w / 2, b = a + e, drop = rise * e / a;
    const profile = (points: number[][], depth: number) =>
      "extrude2d([" + points.map(pair => "(" + pair.join(",") + ")").join(",") + "]," +
      (-depth / 2) + "," + depth / 2 + ") | rot(90,0,0) | move(0,0," + h + ")";
    lines.push(name + " = " + source);
    const plank = finish("#75432e", "Fascia");
    const ridge = finish("#233e43", "Ridge", .1, .65);
    add("Gables", [profile([[-a, 0], [a, 0], [0, rise]], d)], finish("#d49258", "Cedar"));
    add("Roof", [profile([[-b, -drop], [0, rise], [b, -drop], [b, r - drop], [0, rise + r], [-b, r - drop]], d + 2 * e)],
      finish(color, "Roof", .14, .61));
    add("Fascia", [-1, 1].map(sign => box(130, d + 2 * e, 140, sign * (b - 70), 0, h - drop - 50)), plank);
    add("TieBeams", [-1, 1].map(sign => box(w, 140, 175, 0, sign * d / 2, h - 80)), plank);
    add("Ridge", [box(200, d + 2 * e + 40, 120, 0, 0, h + rise + r - 10)], ridge);
    // A chimney is specific to the cottage template, not inferred from wall photographs.
    if (building.photographed) return parts;
    const x = -w * .275, y = d * .23;
    const top = h + rise * .84 + r + 480;
    const base = h + rise * .26;
    add("Chimney", [box(500, 580, top - base, x, y, (top + base) / 2)], finish("#ad5a40", "Brick"));
    add("Cap", [box(640, 720, 125, x, y, top + 62.5)], ridge);
  }
  return parts;
}
