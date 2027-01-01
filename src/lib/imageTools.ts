import type { ToolDefinition, ToolParameterSchema } from "./toolSchemas";

// The wire contract contains no path, executable, URL, credentials or provider setting.
const name = { type: "string", description: "New PNG attachment filename, e.g. scene.png. No path." };
const source = { type: "string", description: "Input image number as a string (1-based), an earlier PNG attachment filename, latest for last output, or an exact path from the current inspect_images preview. No URLs." };
const prompt = { type: "string", description: "Visual prompt for the image model. Preserve exact user-supplied prompts and constraints." };
const dimension = { type: "integer", description: "Pixels, multiple of 16 in 256..1536." };
const sampling = {
  seed: { type: "integer", description: "Optional 0..4294967295. Omit to randomize." },
  steps: { type: "integer", description: "Optional sampling steps up to 60. Omit for model default." },
};
const matte = {
  key_color: { type: "string", description: "Optional #RRGGBB flat background color to remove." },
  trim: { type: "boolean", description: "Crop empty margins." },
};
const grid = {
  pixel_height: { type: "integer", description: "Pixel art only. Final grid height 8..1024. Omit for original full resolution." },
  colors: { type: "integer", description: "Pixel palette size 2..256, or 0 to keep all colors." },
  outline: { type: "boolean" }, dither: { type: "boolean" },
  style: { type: "string", enum: ["detail", "retro"] },
};
const render = {
  name, prompt, width: dimension, height: dimension, ...sampling,
  transparent: { type: "boolean", description: "For isolated assets. Generate on a flat backdrop then key it to alpha." },
  ...matte, ...grid,
};
const strength = { type: "number", description: "Redraw strength 0.05..1, lower retains more of the input." };

function imageTool(tool: string, description: string, properties: Record<string, ToolParameterSchema>, required: string[]): ToolDefinition {
  return { type: "function", function: { name: tool, description,
    parameters: { type: "object", properties, required: ["name", ...required], additionalProperties: false } } };
}

// Saving is a separate workspace mutation. It must never enter the
// conversation-only attachment surface or grant access to arbitrary vault IDs.
export const SAVE_IMAGE_TOOL = imageTool("save_image", "Save a previous MAIN image attachment as a NEW PNG in the active project. Only for a requested project write. Never overwrites.", {
  name: { type: "string", description: "Exact name of the previously generated chat PNG." },
  path: { type: "string", description: "New project-relative .png path." },
}, ["path"]);

export const IMAGE_TOOLS = [
  imageTool("generate_image", "Create original artwork, illustrations, photos or sprites with the configured local Canvas image model and attach the PNG to chat. No shell, Skill or external service.", render, ["prompt"]),
  imageTool("edit_image", "Redraw an input image using the configured local image model and a prompt. Attach a new PNG.", { ...render, source, strength }, ["source", "prompt"]),
  imageTool("remove_background", "Key a flat backdrop to transparency and attach the PNG. Detects border color by default. Does not regenerate.", {
    name, source, ...matte, tolerance: { type: "integer", description: "0..100" }, remove_shadows: { type: "boolean" },
  }, ["source"]),
  imageTool("pixelize_image", "Convert an input to a new pixel-art PNG using the Canvas grid and palette renderer without diffusion.", {
    name, source, ...grid, ...matte, transparent: { type: "boolean" },
  }, ["source", "pixel_height"]),
  imageTool("segment_image", "Separate a transparent sprite into aligned PNG layers using the current local vision model. Optionally reconstruct covered joints with the configured image model.", {
    name, source, notes: { type: "string", description: "Parts to separate and what must stay attached." },
    repair: { type: "boolean", description: "Fill hidden areas of the remaining body." }, strength, ...sampling,
  }, ["source"]),
];
export const IMAGE_TOOL_NAMES = IMAGE_TOOLS.map(tool => tool.function.name);
export function isImageTool(tool: string) { return IMAGE_TOOL_NAMES.includes(tool); }
