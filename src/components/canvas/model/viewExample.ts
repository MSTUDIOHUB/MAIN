import type { HouseView } from "../../../lib/canvasModelNodes";

// A small original set of measured elevations for trying the entire workflow
// offline. One image pixel represents 10 mm in the wall drawings.
export async function exampleView(view: HouseView) {
  const canvas = document.createElement("canvas");
  const roof = view === "overhead", front = view === "front", back = view === "back";
  const w = canvas.width = roof ? 936 : front || back ? 860 : 580;
  const h = canvas.height = roof ? 656 : 320;
  const g = canvas.getContext("2d")!;
  const rect = (x: number, y: number, width: number, height: number, color: string) => {
    g.fillStyle = color;
    g.fillRect(x, y, width, height);
  };
  const round = (x: number, y: number, r: number, color: string) => {
    g.fillStyle = color;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  };
  let seed = 73;
  function pick<T>(values: T[]) {
    seed = seed * 16807 % 2147483647;
    return values[seed % values.length];
  }
  if (roof) {
    rect(0, 0, w, h, "#8b422f");
    for (let x = 0; x < w; x += 26) {
      for (let y = 0; y < h; y += 41) {
        rect(x + 1, y, 24, 40, pick(["#be603c", "#cc6743", "#cd6c46", "#c16041"]));
        rect(x + 2, y, 5, 40, "#e48d5b");
        rect(x + 19, y, 5, 40, "#ac4e30");
      }
    }
  } else {
    const wood = "#f8e6bc", dark = "#193948", deep = "#25464e";
    for (let y = 0; y < h; y += 16) {
      rect(0, y, w, 16, "#446865");
      rect(0, y, w, 14, pick(["#72988f", "#78a095", "#789e96", "#779b92"]));
      rect(0, y + 13, w, 1, "#94b4a4");
    }
    for (const x of [0, w - 15]) rect(x, 0, 15, h, wood);
    rect(0, 0, w, 22, deep);
    rect(0, 22, w, 7, wood);
    rect(0, 288, w, 32, "#716054");
    for (let row = 0; row < 3; row++) for (let x = -24 * (row % 2); x < w; x += 48) {
      rect(x, 289 + 11 * row, 46, 10, pick(["#ae7452", "#a96b52", "#a5694f", "#965943"]));
    }
    const windowPane = (cx: number, columns: number, box = false) => {
      const width = 46 * columns + 4, x = cx - width / 2, y = 93;
      rect(x - 14, y - 12, width + 28, 165, "#405755");
      rect(x - 10, y - 10, width + 20, 152, wood);
      rect(x, y, width, 132, dark);
      for (let col = 0; col < columns; col++) {
        for (let row = 0; row < 3; row++) {
          rect(x + 4 + 46 * col, y + 4 + row * 43, 38, 38, ["#7ba7ae", "#4c7283", "#305469"][row]);
          rect(x + 4 + 46 * col, y + 4 + row * 43, 38, 4, "#254653");
        }
      }
      rect(x - 19, y - 16, width + 38, 9, wood);
      rect(x - 19, y + 138, width + 38, 9, wood);
      if (!box) return;
      rect(x - 4, y + 140, width + 8, 26, "#8b4d2f");
      rect(x - 9, y + 139, width + 18, 8, "#bd683d");
      for (let k = 3; k < width; k += 11) {
        round(x + k, y + 134, pick([10, 14, 7]), pick(["#546c39", "#23493e", "#758c46"]));
        round(x + k, y + pick([119, 129, 133]), 5, pick(["#fff6ca", "#ec876a", "#ffc05a"]));
      }
    };
    if (front) {
      windowPane(94, 2); windowPane(474, 4, true); windowPane(716, 3, true);
      rect(182, 75, 152, 238, dark);
      rect(185, 79, 146, 233, wood);
      rect(198, 92, 120, 220, dark);
      rect(203, 96, 110, 211, "#d89440");
      for (const x of [211, 261]) {
        rect(x, 108, 44, 78, deep);
        rect(x + 4, 112, 36, 70, "#538092");
        rect(x, 144, 44, 5, deep);
        rect(x, 211, 44, 82, "#a7582d");
        rect(x + 4, 215, 36, 74, "#e4a548");
      }
      rect(166, 66, 184, 12, wood);
      rect(166, 59, 184, 8, deep);
      rect(187, 309, 142, 11, "#bcaa8f");
      round(303, 197, 6, "#323637");
      round(301, 195, 3, "#ffee9c");
    } else if (back) {
      windowPane(192, 4); windowPane(636, 5, true);
    } else if (view === "right") {
      windowPane(175, 3, true); windowPane(420, 2);
    } else windowPane(235, 4);
  }
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(value => value ? resolve(value) : reject(new Error("PNG")), "image/png"));
  return new File([blob], "Cottage-" + view + ".png", { type: "image/png" });
}
