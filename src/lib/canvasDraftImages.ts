import { isSupportedValidationImageDataUrl } from "./validationVisual";
import { MAX_TURN_IMAGE_PARTS } from "./visualContext";

export type CanvasDraftImage = { path: string; dataUrl: string; frameNumber?: number };

type Frame = { dataUrl: string; frameNumber: number };

async function decode(dataUrl: string): Promise<HTMLImageElement | undefined> {
  if (!isSupportedValidationImageDataUrl(dataUrl)) return;
  try {
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    if (image.naturalWidth && image.naturalHeight) return image;
  } catch {
    // A damaged screenshot must not prevent the other frames from being quoted.
  }
}

// Numbered headers sit outside the screenshot so no area marked by the user is covered.
function createSheet(count: number, first: HTMLImageElement) {
  const aspect = Math.min(2, Math.max(.5, first.naturalWidth / first.naturalHeight));
  const columns = Math.max(1, Math.round(Math.sqrt(count / aspect)));
  const rows = Math.ceil(count / columns);
  const width = Math.min(1200, Math.floor(1536 / columns));
  const height = Math.min(1200, Math.floor(1536 / rows));
  const header = Math.min(44, Math.floor(height * .2));
  const gap = Math.min(8, Math.floor(Math.min(width, height) * .04));
  const canvas = document.createElement("canvas");
  canvas.width = columns * width;
  canvas.height = rows * height;
  const ctx = canvas.getContext("2d");
  if (!ctx || !header) return;
  ctx.fillStyle = "#111827";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = "high";
  ctx.textBaseline = "middle";
  ctx.font = `bold ${Math.floor(header * .72)}px sans-serif`;
  return {
    canvas,
    draw(image: HTMLImageElement, index: number, frame: number) {
      const x = index % columns * width;
      const y = Math.floor(index / columns) * height;
      const scale = Math.min((width - 2 * gap) / image.naturalWidth, (height - header - gap) / image.naturalHeight);
      const w = image.naturalWidth * scale;
      const h = image.naturalHeight * scale;
      ctx.fillStyle = "#f8fafc";
      ctx.fillText(`#${frame}`, x + gap, y + header / 2, width - 2 * gap);
      ctx.drawImage(image, x + (width - w) / 2, y + header + (height - header - gap - h) / 2, w, h);
    },
  };
}

export async function packCanvasDraftImages(
  images: readonly CanvasDraftImage[],
  existing: readonly string[],
  language: "zh" | "en",
): Promise<{ added: string[]; mapping: string[]; unavailable: string[] }> {
  const zh = language === "zh";
  const added: string[] = [];
  const mapping: string[] = [];
  const unavailable: string[] = [];
  const targets = new Map<string, string>();
  const frames = images.map((image, i) => ({ ...image, frameNumber: image.frameNumber ?? i + 1 }));
  const unique = new Map<string, Frame>();
  for (const frame of frames) {
    if (!unique.has(frame.dataUrl)) unique.set(frame.dataUrl, frame);
  }

  const attachment = (index: number) => `${zh ? "附件" : "Attachment"} #${index + 1}`;
  const pending: Frame[] = [];
  const slots = MAX_TURN_IMAGE_PARTS - existing.length;
  for (const frame of unique.values()) {
    const index = existing.indexOf(frame.dataUrl);
    if (index >= 0 && index < MAX_TURN_IMAGE_PARTS) {
      if (await decode(frame.dataUrl)) targets.set(frame.dataUrl, attachment(index));
    } else if (slots > 0 && isSupportedValidationImageDataUrl(frame.dataUrl)) {
      pending.push(frame);
    }
  }

  // Balance overflow across the remaining slots, keeping earlier originals intact
  // when possible. Decode sequentially to avoid retaining a pile of full-size bitmaps.
  for (let offset = 0; offset < pending.length && added.length < slots;) {
    const count = Math.max(1, Math.floor((pending.length - offset) / (slots - added.length)));
    const group: Frame[] = [];
    let sheet: ReturnType<typeof createSheet>;
    for (let i = 0; i < count; i++) {
      const frame = pending[offset++];
      const image = await decode(frame.dataUrl);
      if (!image) continue;
      try {
        if (count > 1 && !group.length) sheet = createSheet(count, image);
        sheet?.draw(image, group.length, frame.frameNumber);
      } catch {
        sheet = undefined;
      }
      group.push(frame);
    }
    if (!group.length) continue;

    let composite: string | undefined;
    if (group.length > 1 && sheet) {
      try {
        const result = sheet.canvas.toDataURL("image/jpeg", .9);
        if (isSupportedValidationImageDataUrl(result)) composite = result;
      } catch {
        // If the browser cannot encode a sheet, only claim the original we can attach.
      }
    }
    const payload = composite ?? group[0].dataUrl;
    let index = existing.indexOf(payload);
    if (index < 0) {
      index = existing.length + added.length;
      added.push(payload);
    }
    const target = attachment(index);
    if (!composite) {
      targets.set(payload, target);
    } else {
      for (const frame of group) {
        targets.set(frame.dataUrl, target + (zh ? `（拼图 #${frame.frameNumber}）` : ` (tile #${frame.frameNumber})`));
      }
    }
  }

  for (const frame of frames) {
    const label = `${zh ? "截图" : "Frame"} #${frame.frameNumber}`;
    const target = targets.get(frame.dataUrl);
    if (target) mapping.push(`${label} → ${target}`);
    else unavailable.push(`${label} · ${frame.path}`);
  }
  return { added, mapping, unavailable };
}
