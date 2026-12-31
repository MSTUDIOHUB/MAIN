import { modelRecipeGuide } from "./canvasModelRecipe";

const UI_PREVIEW = "For UI designs or branching flows, show a compact working preview in place of a text tree. Let users try the choices.";

/** An initial format cannot anticipate what the model will discover while working. */
export const AUTO_VISUALIZE_INSTRUCTION = [
  "Choose the clearest final answer. Respect text-only or exact formats. Use prose when sufficient.",
  UI_PREVIEW,
  "If a visual helps, give a brief explanation then one complete Markdown fence like this. Use native controls, unique IDs and one final script. No URLs, libraries, inline handlers or innerHTML. A demo never proves execution.",
  "```present_visual",
  '<select id="mode"><option>A</option><option>B</option></select><label id="extra" hidden>Title<input id="title"></label>',
  '<script>const m=document.getElementById("mode");m.addEventListener("change",()=>{document.getElementById("extra").hidden=m.value!=="B"})</script>',
  "```",
  'For data use a present_canvas fence with chart JSON like {"view":"chart","title":"…","type":"bar","labels":["A","B"],"values":[5,8]}.',
].join("\n");

/** Full examples are reserved for a visual delivery selected by the user or model. */
export const VISUALIZE_FORMATS = [
  "For editable 3D models use one present_canvas JSON fence, without custom HTML. " + modelRecipeGuide,
  UI_PREVIEW,
  'For a chart use one present_canvas JSON fence: {"view":"chart","title":"…","type":"bar","labels":["A","B"],"values":[5,8],"unit":"ms"}. type bar or line. For multiple series replace values by "series":[{"name":"…","values":[5,8]}]. Up to 64 labels, 6 series.',
  'For a custom interactive tool/UI only, use one fenced present_visual block containing a compact HTML fragment (not JSON). MAIN provides theme and controls. Use unique id on each control/result. Use <output id> for changing results. Inherit text color and available width. Use plain HTML, range, number, checkbox, select, button, output, small inline CSS, one final <script>. CSS gradients, @keyframes, media queries and inline SVG shapes, gradients and simple filters with local url(#id) are supported. No external URLs, imports, forms, libraries, assets, storage, host or network. Use responsive sizes, keep labels clear, and bind each control to the visual elements it changes. Isolated JS subset: Math, document.getElementById, .value, .checked, .textContent, element.hidden, .style, .classList, SVG geometry via setAttribute, addEventListener("click"/"input"/"change",fn). Set initial output. No inline event attributes, timers, innerHTML or DOM creation. Close script and fence. Example:',
  '```present_visual',
  '<label>n <input id="n" type="range" min="1" max="10" value="3"></label><output id="total"></output>',
  '<script>const n=document.getElementById("n");function draw(){document.getElementById("total").textContent=n.value*2} n.addEventListener("input",draw);draw()</script>',
  '```',
].join("\n");

export const VISUALIZE_INSTRUCTION = [
  "[MAIN Visualize] /visualize or /可视化 requests an interactive answer in chat. Follow the original task and permissions. This prefix alone never requests files, tools or project changes. Use a brief localized explanation and one complete top-level fenced block. Prefer short native JSON. Use supplied facts, label demo values. Never claim an action was executed from a visual.",
  'For numeric sliders use ```present_canvas with JSON like {"view":"compute","title":"…","nodes":[{"id":"n","kind":"parameter","title":"数量","min":1,"max":20,"step":1,"value":3},{"id":"p","kind":"constant","title":"单价","value":2},{"id":"t","kind":"calculate","title":"总额","op":"multiply","left":"n","right":"p"},{"id":"ok","kind":"check","title":"预算","input":"t","op":"lte","threshold":20}]} then close fence. Use add/subtract/multiply/divide/min/max, lte/lt/eq/gt/gte. Keep units in titles. Use only needed nodes.',
  'Other present_canvas JSON: {"view":"table","title":"…","columns":["…"],"rows":[["…"]]} or {"view":"compare","title":"…","options":[{"title":"A","detail":"…"},{"title":"B","detail":"…"}]}. Relationships may use a mermaid fence.',
  'For project relationships, prefer a local scan card: present_canvas {"view":"impact","title":"…","path":"src/app.ts","direction":"dependents","depth":1} for a known relative file, or {"view":"structure","title":"…","domain":"typescript"} for a symbol or document map (typescript/csharp/gdscript/markdown, optional path or symbol). Opening the card scans locally. Never invent results.',
  VISUALIZE_FORMATS,
].join("\n");
