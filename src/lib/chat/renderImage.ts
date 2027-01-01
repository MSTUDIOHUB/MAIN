import type { AppConfig } from "../appTypes";
import { imageSizes, type ImageResult } from "../canvasArtwork";
import { imagePrompt, defaultArtBrief } from "../canvasArtPrompt";
import { decode, openPicture, processPicture, surface, type Picture } from "../canvasImageData";
import { runCanvasImage } from "../canvasImageJob";
import { DEFAULT_PIXEL_OPTIONS, isPixelOptions, type PixelOptions } from "../canvasPixelArt";
import { ingestCanvasImagePng } from "../canvasStorage";
import { artifactDigest, contentType, isChatArtifact, type ChatArtifact } from "../chatArtifact";
import { IMAGE_TOOLS } from "../imageTools";
import { drawPart, mapParts } from "../canvasArtParts";
import { inspectParts } from "../canvasPartVision";
import { repairView, visionView } from "../canvasPartImages";
import { planRegions, prepareUnderpaint, repairPrompt, repairedBody } from "../canvasPartRepair";

type Args = Readonly<Record<string, unknown>>;
type Render = Omit<ImageResult, "dataUrl">;

function validate(tool: string, args: Args) {
  const schema = IMAGE_TOOLS.find(item => item.function.name === tool)?.function.parameters;
  if (!schema || contentType(args.name) !== "image/png") throw Error("Give a .png filename without a path.");
  for (const key of schema.required) if (typeof args[key] === "undefined") throw Error("Missing " + key);
  for (const [key, value] of Object.entries(args)) {
    const field = Object.prototype.hasOwnProperty.call(schema.properties, key) && schema.properties[key];
    if (!field || (field.type === "integer" ? !Number.isInteger(value) : typeof value !== field.type) ||
      (typeof value === "number" && !Number.isFinite(value)) || (typeof value === "string" && !value.trim()) ||
      (field.enum && !field.enum.includes(String(value)))) throw Error("Invalid image tool argument: " + key.slice(0, 60));
  }
  if (typeof args.key_color === "string" && !/^#[0-9a-f]{6}$/i.test(args.key_color)) throw Error("Use #RRGGBB for key_color.");
  if (!args.pixel_height && (args.colors !== undefined || args.style || args.outline || args.dither)) throw Error("Set pixel_height to request pixel art.");
}

function outputOptions(tool: string, args: Args): PixelOptions {
  const options = DEFAULT_PIXEL_OPTIONS;
  const key = args.key_color ? "custom" : args.transparent || tool === "remove_background" ? "auto" : "none";
  return {
    ...options, key, keyColor: String(args.key_color || options.keyColor),
    tolerance: Number(args.tolerance ?? options.tolerance), trim: args.trim === true,
    removeShadows: args.remove_shadows === true,
    pixel: !!args.pixel_height, height: Number(args.pixel_height ?? options.height),
    colors: Number(args.colors ?? options.colors), style: args.style === "retro" ? "retro" : "detail",
    outline: args.outline === true, dither: args.dither === true,
  };
}

async function attach(name: string, picture: Picture, pixelArt: boolean, signal: AbortSignal, layer = false) {
  const image = await decode(picture.url);
  const { width, height } = image;
  // Keep review and UI history small. Only the original is used for editing or export.
  const scale = Math.min(1, (layer ? 64 : 160) / Math.max(width, height));
  const ctx = surface(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, ctx.canvas.width, ctx.canvas.height);
  const dataUrl = ctx.canvas.toDataURL();
  signal.throwIfAborted();
  const meta = await ingestCanvasImagePng(name, picture.url);
  signal.throwIfAborted();
  const result: ChatArtifact = { name, mimeType: meta.mime, width, height, pixelArt,
    byteLength: meta.sizeBytes, assetId: meta.assetId, dataUrl };
  if (!isChatArtifact(result)) throw Error("Could not verify stored image.");
  return result;
}

async function separate(input: Picture, name: string, args: Args, config: AppConfig, signal: AbortSignal,
    generate: (prompt: string, width: number, height: number, input?: Picture) => Promise<Picture>) {
  const { width, height } = input;
  const ctx = surface(width, height);
  ctx.drawImage(await decode(input.url), 0, 0);
  const source = ctx.getImageData(0, 0, width, height);
  if (mapParts(source, []).issue) throw Error("Provide a transparent subject. Key a flat background first.");
  const plan = await inspectParts(config, visionView(source), String(args.notes ?? ""), signal, false);
  signal.throwIfAborted();
  const regions = planRegions(plan, width, height);
  const map = mapParts(source, regions, true);
  if (map.issue) throw Error("Unusable selection (" + map.issue.code + "). Refine the anatomy notes or adjust in Canvas.");
  const frame = ctx.createImageData(width, height);
  let repaired = 0;
  if (args.repair) {
    const under = prepareUnderpaint(source, map);
    if (under.count) {
      const view = repairView(under.guide, under.background, false);
      const result = await generate(repairPrompt(plan, under.background, regions), view.picture.width, view.picture.height, view.picture);
      const body = repairedBody(source, map, under, await view.read(result.url));
      frame.data.set(body.data);
      repaired = body.count;
    }
  }
  if (!repaired) drawPart(source.data, map, 0, frame.data);
  const picture = () => {
    ctx.putImageData(frame, 0, 0);
    return { url: ctx.canvas.toDataURL(), width, height };
  };
  const body = picture();
  const layers: ChatArtifact[] = [];
  for (const [i, region] of regions.entries()) {
    signal.throwIfAborted();
    drawPart(source.data, map, i + 1, frame.data);
    const filename = name.slice(0, -4).slice(0, 58) + "-" + (i + 1) + "-" + region.name + ".png";
    if (contentType(filename) !== "image/png") throw Error("Invalid part name.");
    layers.push(await attach(filename, picture(), false, signal, true));
  }
  return { body, layers, repaired };
}

export async function renderImageAttachment(tool: string, args: Args, config: AppConfig, signal: AbortSignal,
    resolve: (source: string) => Promise<string>, progress?: (step: number, total: number) => void) {
  validate(tool, args);
  signal.throwIfAborted();
  const name = String(args.name);
  const options = outputOptions(tool, args);
  if (!isPixelOptions(options)) throw Error("Use pixel_height 8..1024, colors 0 or 2..256, and tolerance 0..100.");
  const modelPath = config.local?.imageModel;
  const source = args.source ? await openPicture(await resolve(String(args.source))) : undefined;
  let generation: Render | undefined;
  async function generate(prompt: string, width: number, height: number, input?: Picture) {
    if (!modelPath?.startsWith("/")) throw Error("Select a local image model in Settings > Local engine > Image model.");
    const { dataUrl, ...info } = await runCanvasImage({
      jobId: crypto.randomUUID(), prompt, modelPath, width, height,
      steps: args.steps === undefined ? null : Number(args.steps),
      seed: args.seed === undefined ? crypto.getRandomValues(new Uint32Array(1))[0] : Number(args.seed),
      ...(input && { sourceDataUrl: input.url, strength: Number(args.strength ?? .5) }),
    }, signal, progress);
    generation = info;
    return { url: dataUrl, width: info.width, height: info.height };
  }
  let picture = source;
  let layers: ChatArtifact[] | undefined, repaired: number | undefined;
  if (tool === "generate_image" || tool === "edit_image") {
    const fit = (side: number) => Math.max(256, Math.min(1536, Math.round(side / 16) * 16));
    const width = Number(args.width ?? (source ? fit(source.width) : imageSizes[0][0]));
    const height = Number(args.height ?? (source ? fit(source.height) : imageSizes[0][1]));
    const prompt = imagePrompt({ prompt: String(args.prompt), mode: source ? "reference" : "text", width, height,
      pixel: options.pixel, brief: defaultArtBrief, keyColor: options.key === "none" ? undefined : options.keyColor });
    picture = await generate(prompt, width, height, source);
  } else if (tool === "segment_image" && source) {
    ({ body: picture, layers, repaired } = await separate(source, name, args, config, signal, generate));
  }
  if (!picture) throw Error("Missing input image.");
  const output = await processPicture(picture, options, signal);
  if (output.missingMatte || output.clearPixels === output.width * output.height) {
    throw Error("Could not isolate a subject. Use a flat contrasting background or adjust the color key.");
  }
  const file = await attach(name, output, options.pixel, signal);
  // Preserve the pre-processing image for non-destructive edits in Canvas.
  const masterId = picture.url === output.url ? file.assetId : (await ingestCanvasImagePng(name, picture.url)).assetId;
  signal.throwIfAborted();
  const artifact = { ...file, masterId, outputOptions: options, ...(layers && { layers }) };
  if (!isChatArtifact(artifact)) throw Error("Could not verify image metadata.");
  const { width, height, byteLength, mimeType } = artifact;
  const receipt = { type: "chat.artifact", success: true, name, width, height, byteLength, mimeType,
    dataUrlDigest: artifactDigest(artifact), renderer: tool, artSource: generation ? "local_model" : "local_processing",
    generation, transparentPixels: output.clearPixels, layers: layers?.map(part => part.name), repairedPixels: repaired,
    delivery: "Attached full-size PNG to this chat. Refer to filenames. No project file was written." };
  return { artifact, receipt, preview: output.url.length <= 7_000_000 ? output.url : artifact.dataUrl };
}
