import test from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { loadSculta } from "sculta-3d";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { addCanvasEdge, canConnectCanvasNodes, createCanvasBoard, duplicateCanvasNode, removeCanvasNodes, updateCanvasNode } =
  load("src/lib/canvasBoard.ts");
const { compileModel, modelGroup, modelInputs, modelSnapshot, setModelInput, wiredValue } = load("src/lib/canvasModel.ts");
const { generateModel } = load("src/lib/canvasModelGenerate.ts");
const { parseModelRecipe } = load("src/lib/canvasModelRecipe.ts");
const { captureModelState, extendModel, restoreModelState } = load("src/lib/canvasModelEdit.ts");
const { buildScultaModel, modelFormats } = load("src/lib/scultaEngine.ts");
const { readCanvasAnswer, pinCanvasAnswer, pinnedAnswerIds } = load("src/lib/canvasAnswer.ts");
const engine = await loadSculta();
const end = board => board.nodes.at(-1).id;
const render = (board, format = "glb", images) => {
  const {code, error, projection} = compileModel(board, end(board), "en", undefined, images);
  assert.ifError(error);
  return buildScultaModel(engine, {code, format, projection});
};
const asGraph = nodes => parseModelRecipe({ view: "model3d", title: "Test", nodes }, "en");
const box = {id:"a", op:"box", sizeX:48, sizeY:32, height:16};
const cut = [
  box, {id:"b", op:"cylinder", params:{radius:6, height:20}}, {id:"c", op:"cut", shape:"a", tool:"b"},
];
function glbJSON(bytes) {
  const buffer = Buffer.from(bytes);
  assert.equal(buffer.toString("ascii", 0, 4), "glTF");
  assert.equal(buffer.readUInt32LE(4), 2);
  assert.equal(buffer.readUInt32LE(8), buffer.length);
  return JSON.parse(buffer.subarray(20, 20 + buffer.readUInt32LE(12)).toString());
}

test("the four built-in graphs produce validated solids and no cutter leaks into the preview", () => {
  for (const template of ["plate", "wheel", "planter", "cabin"]) {
    const board = modelGroup(template, "zh");
    assert.equal(board.schemaVersion, 5);
    assert.equal(board.nodes.at(-1).op, "preview");
    const model = render(board);
    assert.ok(model.triangles > 0 && model.volume > 0);
    const json = glbJSON(model.bytes);
    const assembly = template === "cabin";
    assert.equal(json.meshes.length, assembly ? 14 : 1);
    if (assembly) {
      assert.equal(model.triangles, 1112);
      assert.deepEqual(model.size.map(Math.round), [8360, 6200, 5749]);
      assert.equal(json.materials.length, 10);
      for (const mesh of json.meshes) for (const p of mesh.primitives) {
        const accessors = ["POSITION", "NORMAL", "TEXCOORD_0"].map(k => json.accessors[p.attributes[k]]);
        assert.ok(accessors.every(a => a.count === accessors[0].count && a.count > 0));
      }
    }
  }
});

test("Sculta processes every primitive, transformation, boolean, repeat and surface operation", () => {
  for (const op of ["box", "cylinder", "cone", "sphere", "torus", "gear", "room"]) {
    const result = render(modelGroup(op, "en"));
    assert.equal(result.parts, 1, op);
    assert.ok(result.volume > 0);
  }
  for (const [op, params] of [
    ["move", {dx:10,dz:-12}], ["rotate", {rx:90}], ["scale", {factor:2}], ["bevel", {width:2}],
    ["shell", {wall:2}], ["material", {color:"#b85b29"}], ["array", {dx:60,count:3}], ["radial", {distance:55,count:4}],
  ]) {
    const result = render(asGraph([box, {id:"x", op, shape:"a", ...params}]));
    if (op === "rotate") assert.deepEqual(result.size.map(Math.round), [48,16,32]);
    if (op === "scale") assert.deepEqual(result.size, [96,64,32]);
    if (op === "array" || op === "radial") assert.equal(result.components, params.count);
    if (op === "material") assert.equal(glbJSON(result.bytes).materials[0].name, "Surface");
  }
  const volume = render(asGraph([box])).volume;
  const sub = render(asGraph(cut)).volume;
  const add = render(asGraph([...cut.slice(0,2), {...cut[2],op:"union"}])).volume;
  const overlap = render(asGraph([...cut.slice(0,2), {...cut[2],op:"intersect"}])).volume;
  assert.ok(sub < volume && volume < add);
  assert.ok(Math.abs(sub + overlap - volume) < .001);
});

test("wires enforce type, units, single inputs, ancestry, and block cyclic or excessive computation", () => {
  let board = modelGroup("plate","en");
  const [plate, tool, boolean, view] = board.nodes;
  const slider = {id:"slider",kind:"parameter",title:"length",unit:"cm",x:0,y:0,min:1,max:22,value:8.5,step:.5};
  board.nodes.push(slider);
  assert.equal(canConnectCanvasNodes(board, view.id, boolean.id, "shape"), false);
  assert.equal(canConnectCanvasNodes(board, tool.id, view.id, "shape"), false);
  assert.equal(canConnectCanvasNodes(board, slider.id, view.id, "shape"), false);
  assert.equal(canConnectCanvasNodes(board, tool.id, plate.id, "sizeX"), false);
  assert.equal(canConnectCanvasNodes(board, slider.id, plate.id, "sizeX"), true);
  board = addCanvasEdge(board, slider.id, plate.id, "sizeX");
  assert.equal(wiredValue({value:2, unit:"in"},"sizeX"),50.8);
  assert.equal(wiredValue({value:.4, unit:"m"},"radius"),400);
  assert.equal(wiredValue({value:1, unit:"ms"},"radius"),undefined);
  const model = compileModel(board,view.id,"en");
  assert.match(model.code,/box\(85,40,8\)/);
  const invalid = updateCanvasNode(board,slider.id,{unit:"s"});
  assert.equal(compileModel(invalid,view.id,"en").code, "");
  assert.equal(setModelInput(board,boolean.id,"tool",view.id),board);
  const disconnected = setModelInput(board,boolean.id,"tool","");
  assert.match(compileModel(disconnected,view.id,"en").error,/Connect Tool/);
  assert.throws(() => asGraph([box, {id:"x",op:"array",shape:"a",count:64},
    {id:"y",op:"array",shape:"x",count:64}]), /copies/);
  const cyclic = { ...board, edges: [...board.edges, {id:"cycle",target:boolean.id,source:view.id,targetHandle:"shape"}] };
  assert.match(compileModel(cyclic,view.id,"en").error,/cycles/);
});

test("a new branch never rewires the first preview and model undo preserves unrelated work", () => {
  const board = modelGroup("box","en");
  const [base,view] = board.nodes;
  const saved = captureModelState(board);
  const place = (_, {x,y}) => ({x,y});
  const next = extendModel(board,view.id,"cut","en",place,{primitive:"cylinder"});
  assert.equal(next.output,view.id);
  const before = modelInputs(next.board,view.id);
  assert.notEqual(before.shape,base.id);
  const branch = extendModel(next.board,view.id,"material","en",place,undefined,true);
  assert.notEqual(branch.output,view.id);
  assert.deepEqual(modelInputs(branch.board,view.id),before);
  const note = {id:"other",kind:"note",markdown:"edited",title:"Later",x:120,y:120};
  branch.board.nodes.push(note);
  const undone = restoreModelState(branch.board, saved);
  assert.deepEqual(undone.nodes, [base,view,note]);
  assert.deepEqual(undone.edges,board.edges);
  const clone = duplicateCanvasNode(undone,base.id);
  assert.equal(clone.board.nodes.at(-1).op,"box");
  assert.equal(removeCanvasNodes(clone.board,[base.id]).edges.length,0);
});

test("chat answers pin once with fresh ids, nested or flat numeric fields, and never run arbitrary output", () => {
  const recipe = {view:"model3d",title:"Block",nodes:cut};
  const source = {sessionKey:"s",turnId:"t",messageId:"m"};
  const answer = readCanvasAnswer(recipe,"block");
  assert.equal(answer?.view,"model3d");
  const board = pinCanvasAnswer(createCanvasBoard(), source, answer);
  assert.equal(pinnedAnswerIds(board,source,answer.id).length,4);
  assert.equal(pinCanvasAnswer(board,source,answer).nodes.length,4);
  assert.ok(board.nodes.every(n=>!answer.model.nodes.find(m=>m.id===n.id)));
  assert.deepEqual(render(board).size,[48,32,16]);
  const input = asGraph([{...box, title:'load("/private/path")'}]);
  assert.doesNotMatch(compileModel(input,end(input),"en").code,/load|private/);
  for (const nodes of [
    [], [box,box], [{...box,op:"constructor"}], [{...box,op:"trace"}], [{...box,op:"lathe"}],
    [{...box,op:"preview"}], [{...box,params:{sizeX:45}}], [{...box,code:"load()"}],
    [{...box,height:NaN}], [{...box,sizeX:"34"}], [{...box,sizeY:-2}], [{...box,op:"load"}],
    [box,{...box,id:"unused"}], [box,{id:"x",op:"move",shape:"x"}],
    [box,{id:"x",op:"material",shape:"a",color:"#123xyz"}], [cut[2],...cut.slice(0,2)],
    [{id:"a",op:"cylinder",segments:4.1}], [box,{id:"b",op:"roof",shape:"a"}],
  ]) assert.throws(()=>asGraph(nodes));
  assert.equal(readCanvasAnswer({...recipe,script:"result=load()"},"block"),null);
});

function bitmap(width, height, paint) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const value = paint(x,y);
    data.set([value, value, value, value == null ? 0 : 255], (y * width + x) * 4);
  }
  return {width, height, data};
}
function imageBoard(op) {
  const board = modelGroup(op,"zh");
  const file = {kind:"file",title:"confidential",path:"private/photo.jpg",id:"source",x:0,y:0};
  board.nodes.unshift(file);
  return addCanvasEdge(board, file.id, board.nodes[1].id, "image");
}

test("dark, light, and transparent masks preserve a hole and nested islands without sending pixels to downstream notes", () => {
  const board = imageBoard("trace");
  const target = board.nodes.at(-1);
  const snapshot = modelSnapshot(board,target,"en");
  assert.match(snapshot,/traceWidth/);
  assert.doesNotMatch(snapshot,/private|photo|Reading image|data:image/);
  const trace = board.nodes[1];
  assert.notEqual(snapshot, modelSnapshot(updateCanvasNode(board,trace.id,{params:{...trace.params,thickness:8}}),target,"en"));
  assert.match(compileModel(board,target.id,"en").error,/Reading image/);
  const blank = bitmap(90,90,()=>255);
  assert.match(compileModel(board,target.id,"en",undefined,new Map([["source",blank]])).error,/No outline/);
  for (const [fg,bg] of [[0,255],[255,0],[0,null]]) {
    const ring = bitmap(100,100,(x,y)=>{
      const r = Math.hypot(x-49.5,y-49.5);
      return r >= 15 && r <= 40 ? fg : bg;
    });
    const images = new Map([["source",ring]]);
    const result = render(board,"glb",images);
    assert.deepEqual(result.size.map(Math.round),[80,80,6]);
    const raw = updateCanvasNode(board,trace.id,{params:{...trace.params,simplify:0}});
    assert.ok(render(raw,"glb",images).triangles > result.triangles);
    const session = engine.createSession();
    try {
      session.insertAsset("ring.glb",result.bytes);
      const part = session.eval('r = load("ring.glb")',{strict:true}).parts.r;
      assert.ok(part.watertight);
      assert.equal(part.genus,1);
    } finally { session.free(); }
    const nested = bitmap(100,100,(x,y)=>{
      const r = Math.hypot(x-49.5,y-49.5);
      return (r >= 15 && r <= 40) || r < 7 ? fg : bg;
    });
    assert.equal(render(board,"glb",new Map([["source",nested]])).components,2);
  }
});
test("a side profile produces a round solid, with explicit controls for height, diameter and segmentation", () => {
  const board = imageBoard("lathe");
  const image = bitmap(96,120,(x,y)=>Math.abs(x-47.5)<(y<20?15:36)?48:null);
  const images = new Map([["source",image]]);
  assert.deepEqual(render(board,"glb",images).size.map(Math.round),[90,90,150]);
  const node = board.nodes[1];
  const next = updateCanvasNode(board,node.id,{params:{...node.params,diameterScale:2,segments:24,profileHeight:200}});
  assert.deepEqual(render(next,"glb",images).size.map(Math.round),[240,240,200]);
  images.set("source",bitmap(32,32,(x,y)=> y === 12 || x < 3 || x > 27 ? null : 0));
  assert.match(compileModel(board,end(board),"en",undefined,images).error,/gaps/);
});

function packageContents(bytes) {
  const tar = gunzipSync(bytes);
  const files = new Map();
  for (let i=0; i<tar.length && tar[i];) {
    const path = tar.toString("utf8",i,i+100).split("\0")[0];
    const length = parseInt(tar.toString("ascii",i+124,i+136),8);
    assert.match(path,/^[a-f0-9]{32}\/(asset|asset\.meta|pathname)$/);
    assert.equal(tar[i+156],48);
    assert.ok(!files.has(path));
    files.set(path,tar.toString("utf8",i+512,i+512+length));
    i += 512 * (1+Math.ceil(length/512));
  }
  return files;
}

test("exports use the exact evaluated geometry, meter-scale Y-up game meshes and script-free URP packages", () => {
  for (const template of ["plate","cabin"]) {
    const board = modelGroup(template,"zh");
    for (const format of modelFormats) {
      const model = render(board,format);
      const bytes = Buffer.from(model.bytes);
      if (format === "glb") glbJSON(bytes);
      else if (format === "godot") assert.ok(glbJSON(bytes).nodes.every(node => node.name.endsWith("-col")));
      else if (format === "unitypackage") {
        const files = packageContents(bytes);
        assert.equal(files.size,template === "plate" ? 6 : 33);
        let dae = 0;
        for (const [entry,path] of files) if (entry.endsWith("/pathname")) {
          assert.match(path,/^Assets\/MAIN_(Model|Cottage)_[a-f0-9]{8}\/[a-zA-Z0-9_-]+\.(dae|mat)$/);
          const id = entry.split("/")[0], asset = files.get(id + "/asset"), meta = files.get(id + "/asset.meta");
          assert.ok(meta.includes("guid: " + id));
          if (path.endsWith(".dae")) {
            dae++;
            assert.ok(meta.includes("addColliders: 1"));
            assert.equal(asset,Buffer.from(render(board,"dae").bytes).toString());
          } else assert.match(asset,/!u!21 .*\nMaterial:/);
        }
        assert.equal(dae,1);
      }
      else if (format === "dae") {
        const xml = bytes.toString();
        assert.ok(xml.includes('meter="1"') && xml.includes("Y_UP") && xml.includes('semantic="TEXCOORD"'));
        assert.equal((xml.match(/<geometry /g)??[]).length,model.parts);
        assert.ok(xml.endsWith("</COLLADA>"));
      }
      else if (format === "stl") assert.equal(84+50*bytes.readUInt32LE(80),bytes.length);
      else if (format === "3mf") assert.equal(bytes.toString("ascii",0,2),"PK");
      else if (format === "obj") assert.match(bytes.toString(),/^# Exported by sculta/);
      else if (format === "png") assert.equal(bytes.toString("ascii",1,4),"PNG");
      else if (format === "step") assert.match(bytes.toString(),/^ISO-10303-21;/);
      else if (format === "sculta") assert.equal(bytes.toString(), compileModel(board,end(board),"zh").code);
      else assert.fail("Unexpected format " + format);
    }
  }
});

test("a single repair follows a bad model response, on the same lane and without tools, before insertion", async () => {
  const messages = [];
  const controller = new AbortController();
  let repairs = 0, checked = 0;
  const config = {activeProfile:"local",local:{provider:"OMLX",model:"test-lane",endpoint:"http://localhost:1234/v1"}};
  const stream = {
    resolveJsonObjectOutputOptions: () => ({}),
    async streamChatCompletion(history, settings, callbacks, signal, tools) {
      assert.equal(settings.model,"test-lane");
      assert.deepEqual(tools,[]);
      assert.equal(signal,controller.signal);
      messages.push(structuredClone(history));
      return {content:JSON.stringify({view:"model3d",title:"Test",nodes:messages.length === 1 ? [] : [box]})};
    },
  };
  const args = {language:"zh",config,signal:controller.signal,stream,modelRef:"local",prompt:"房屋",
    image:"data:image/png;base64,synthetic",repairing:()=>repairs++,
    check:async code=>{ checked++; assert.ok(buildScultaModel(engine,{code,format:"glb"}).triangles); }};
  const result = await generateModel(args);
  assert.equal(repairs,1);
  assert.equal(checked,1);
  assert.equal(result.nodes.length,2);
  assert.equal(messages.length,2);
  assert.deepEqual(messages[0],messages[1].slice(0,2));
  assert.deepEqual(messages[0][1].content[1],{type:"image_url",image_url:{url:args.image}});
  assert.match(messages[1][2].content,/Validation error/);
  await assert.rejects(generateModel({...args,check:async()=>{throw Error("invalid mesh")}}),/invalid mesh/);
  assert.equal(messages.length,4);
  controller.abort();
  await assert.rejects(generateModel(args),{name:"AbortError"});
  assert.equal(messages.length,4);
});

test("model adjustments are restricted to visible unlocked properties without disclosing source paths or pixels", async () => {
  const {readAdjustment, proposeAdjustment, applyAdjustment} = load("src/lib/canvasModelAdjust.ts");
  const board = imageBoard("trace");
  const images = new Map([["source",bitmap(32,32,(x,y)=>x<8||x>23||y<8||y>23 ? null : 255)]]);
  const frames = new Map([["slider",{value:50,unit:"mm"}]]);
  const node = board.nodes[1];
  node.title = "confidential";
  board.nodes.unshift({kind:"parameter",id:"slider",title:"private number",x:1,y:1,unit:"mm",value:50,min:1,max:100,step:1});
  const linked = addCanvasEdge(board,"slider",node.id,"traceWidth");
  const program = compileModel(linked,end(linked),"en",frames,images);
  assert.ifError(program.error);
  const source = {board:linked,frames,images,program};
  for (const change of [
    {step:1,params:{traceWidth:25}}, {step:1,params:{thickness:0}}, {step:1,params:{unrelated:1}},
    {step:1,op:"box"}, {step:1,shape:"x"}, {step:1,code:"load()"}, {step:1,color:"javascript:alert()"},
    {step:1,params:{thickness:6}}, {step:2,params:{thickness:4}}, {step:0,color:"#cd0000"},
  ]) assert.throws(()=>readAdjustment({changes:[change]},source,"en"));
  const change = {step:1,params:{thickness:14},color:"#147765"};
  assert.throws(()=>readAdjustment({changes:[change,change]},source,"en"));
  const options = {language:"en",modelRef:"active",prompt:"increase thickness and recolor",
    signal:new AbortController().signal,config:{activeProfile:"local",local:{provider:"OMLX",model:"local"}},
    check:async code=>assert.deepEqual(buildScultaModel(engine,{code,format:"glb"}).size,[50,50,14]),
    repairing:()=>assert.fail("No repair expected"),
    stream:{resolveJsonObjectOutputOptions:()=>({}),async streamChatCompletion(messages) {
      assert.doesNotMatch(JSON.stringify(messages),/source|private|photo|confidential|image_url|extrude2d/);
      const request = JSON.parse(messages[1].content);
      assert.deepEqual(request.steps[0].locked,{traceWidth:50});
      return {content:JSON.stringify({changes:[change]})};
    }}};
  const proposal = await proposeAdjustment(options,source);
  assert.equal(proposal.changes[0].fields.length,2);
  const applied = applyAdjustment(linked,proposal.changes);
  assert.equal(applied.edges,linked.edges);
  assert.equal(applied.nodes[2].params.thickness,14);
  assert.equal(node.params.thickness,6);
  const replaced = updateCanvasNode(linked,node.id,{title:"newer"});
  assert.equal(applyAdjustment(replaced,proposal.changes),replaced);
});

const {houseFromViews} = load("src/lib/canvasModelMulti.ts");
const {estimateHouse, fullView, validCorners, viewTransform} = load("src/lib/canvasModelViews.ts");
const {readScene} = load("src/lib/scultaScene.ts");
const {bakeTextures} = load("src/lib/scultaTexture.ts");

function elevations(slots = ["front","right","back","left","overhead"]) {
  const sources = {}, images = new Map();
  for (const [i,id] of slots.entries()) {
    sources[id] = {id, kind:"file", x:0, y:0, path:"secret/" + id + ".jpg", title:"private-" + id};
    const pixels = bitmap(64,32,(x,y)=> x<16 && y<8 ? 247 : 35+i*32);
    images.set(id,{...pixels,photo:{...pixels,revision:i+1}});
  }
  const board = houseFromViews({sources, dimensions:{buildingWidth:8600,buildingDepth:5800,entryWidth:1200,entryCenter:30},
    alignment:{front:fullView}, roofRise:1600},"en");
  const house = board.nodes.find(n=>n.op==="elevations");
  return {board,images,house};
}
test("perspective calibration maps all corners in order and estimates scale from matching elevations", () => {
  const skew = [.11,.04,.93,.10,.87,.91,.07,.80];
  assert.ok(validCorners(skew));
  for (const bad of [[0,0,1,1,1,0,0,1],[0,0,1,0,1,0,0,1],[0,0,1,0,1,1,0,-.1],[],[0,0,1,0,1,1,0,NaN]]) {
    assert.equal(validCorners(bad),false);
  }
  const [a,b,c,d,e,f,g,h] = viewTransform(skew);
  for (const [index,[u,v]] of [[0,0],[1,0],[1,1],[0,1]].entries()) {
    const z = g*u+h*v+1;
    assert.ok(Math.abs((a*u+b*v+c)/z-skew[index*2]) < 1e-8);
    assert.ok(Math.abs((d*u+e*v+f)/z-skew[index*2+1]) < 1e-8);
  }
  assert.deepEqual(estimateHouse(8600,{front:{width:860,height:400},back:{width:860,height:320},left:{width:580,height:320}},
    {front:[0,.1,1,.1,1,.9,0,.9]}),{wallHeight:3200,buildingDepth:5800});
});

test("view links are typed, recalibrate after replacement, and never leak images into scripts or prompts", () => {
  const {board, images, house} = elevations(["front","left","back"]);
  const compile = b => compileModel(b, end(b),"en",undefined,images);
  assert.equal(board.edges.length,5);
  assert.equal(canConnectCanvasNodes(board,"front",house.id,"image"),false);
  assert.equal(canConnectCanvasNodes(board,"left",house.id,"front"),false);
  assert.equal(canConnectCanvasNodes(board,"left",house.id,"buildingWidth"),false);
  const detached = setModelInput(board,house.id,"front","");
  assert.match(compile(detached).error,/Connect front/);
  assert.equal(compile(detached).code,"");
  const wired = setModelInput(detached,house.id,"front","back");
  assert.equal(wired.nodes.find(n=>n.id===house.id).alignment.front,undefined);
  assert.ok(compile(wired).projection);
  const bad = updateCanvasNode(board,house.id,{alignment:{front:[0,0,1,1,1,0,0,1]}});
  assert.match(compile(bad).error,/four corners/);
  const clipped = updateCanvasNode(board,house.id,{params:{...house.params,entryCenter:1}});
  assert.match(compile(clipped).error,/doorway/);
  const program = compile(board);
  assert.ok(program.code && program.projection);
  const silent = compileModel(board,end(board),"en");
  assert.ok(silent.error && !silent.code);
  const note = modelSnapshot(board,board.nodes.at(-1),"en");
  assert.doesNotMatch(note+program.code,/private-|secret\/|base64|image\/png|pixels|revision|data:image|Chimney/);
  assert.ok(note.includes("entryCenter"));
  assert.throws(()=>asGraph([{id:"x",op:"elevations"}]));
  const {readAdjustment} = load("src/lib/canvasModelAdjust.ts");
  const proposal = readAdjustment({changes:[{step:1,params:{buildingWidth:7200}}]},
    {board,images,frames:new Map(),program},"en");
  assert.equal(proposal.program.projection.key,program.projection.key);
  assert.notEqual(proposal.program.code,program.code);
  const atlas = bakeTextures(program.projection).walls;
  const pixel = (x,y)=>atlas.rgb[(y*atlas.side+x)*3];
  assert.equal(pixel(110,110),35);
  assert.equal(pixel(380,110),222); // missing right side retains paint
  assert.equal(pixel(110,380),99);
  assert.equal(pixel(380,380),67);
  assert.equal(pixel(256,256),222); // interior
  assert.equal(pixel(32,32),247);
  images.get("front").photo.revision += 1;
  assert.notEqual(compile(board).projection.key,program.projection.key);
});

test("both engine files share the textured mesh, include working UVs and keep data-only texture references", () => {
  const {board,images} = elevations();
  const normal = render(board,"glb",images), godot = render(board,"godot",images);
  assert.deepEqual(normal.size.map(Math.round),[9360,6600,5030]);
  assert.equal(normal.triangles,144);
  assert.equal(normal.parts,6);
  const parsed = readScene(normal.bytes), gd = readScene(godot.bytes);
  assert.equal(gd.gltf.nodes.length,6);
  assert.equal(parsed.gltf.images.length,2);
  assert.ok(gd.gltf.nodes.every(n=>n.name.endsWith("-col")));
  assert.ok(parsed.gltf.nodes.every(n=>!n.name.endsWith("-col")));
  assert.equal(parsed.gltf.buffers.length,1);
  for (const [index,file] of parsed.gltf.images.entries()) {
    assert.equal(file.mimeType,"image/png");
    assert.equal(file.uri,undefined);
    assert.deepEqual(parsed.image(index),gd.image(index));
    assert.equal(Buffer.from(parsed.image(index)).toString("ascii",1,4),"PNG");
  }
  const walls = parsed.gltf.nodes.find(n=>n.name==="Walls");
  const mesh = parsed.gltf.meshes[walls.mesh].primitives[0];
  const a = mesh.attributes;
  const p = parsed.array(a.POSITION,3), uv = parsed.array(a.TEXCOORD_0,2), n = parsed.array(a.NORMAL,3);
  const observed = new Set();
  for (let i=0,j=0;i<p.length;i+=3,j+=2) {
    const cell = n[i+2]>.99 && p[i+2]>2.89 ? 0 : n[i]>.99 && p[i]>4.29 ? 1 :
      n[i+2]<-.99 && p[i+2]<-2.89 ? 2 : n[i]<-.99 && p[i]<-4.29 ? 3 : -1;
    if (cell<0) { assert.equal(uv[j],.5); assert.equal(uv[j+1],.5); continue; }
    observed.add(cell);
    const u = [.5+p[i]/8.6,.5-p[i+2]/5.8,.5-p[i]/8.6,.5+p[i+2]/5.8][cell];
    const inset = t=>8.5/256 + (1-17/256)*t;
    assert.ok(Math.abs(2*uv[j]-cell%2-inset(u))<1e-5);
    assert.ok(Math.abs(2*uv[j+1]-(cell>>1)-inset(1-p[i+1]/3.2))<1e-5);
  }
  assert.equal(observed.size,4);
  const files = packageContents(render(board,"unitypackage",images).bytes);
  const entries = [...files.entries()].filter(([key])=>key.endsWith("/pathname"));
  assert.equal(entries.length,8);
  const file = name=>entries.find(([,path])=>path.endsWith("/"+name))[0].split("/")[0];
  for (const name of ["Plaster","Roof"]) {
    const texture = file(name+"Map.png");
    const material = files.get(file(name+".mat")+"/asset");
    assert.ok(files.get(texture+"/asset.meta").includes("TextureImporter:"));
    assert.ok(material.includes("_BaseMap:") && material.includes("fileID: 2800000, guid: "+texture));
  }
  for (const format of ["thumbnail","png"]) {
    const png = Buffer.from(render(board,format,images).bytes);
    assert.equal(png.readUInt32BE(16),format==="png"?1200:400);
  }
  const simple = elevations(["front","right","back"]);
  const {gltf} = readScene(render(simple.board,"glb",simple.images).bytes);
  assert.equal(gltf.images.length,1);
  assert.equal(gltf.images[0].name,"Elevations");
});
