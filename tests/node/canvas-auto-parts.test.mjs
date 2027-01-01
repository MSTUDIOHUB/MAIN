import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./tsModuleLoader.mjs";

const load = createTsModuleLoader();
const { createDefaultAppConfig } = load("src/lib/appConfig.ts");
const { inspectParts, parsePlan, visionUnavailable } = load("src/lib/canvasPartVision.ts");
const { mapParts, drawPart } = load("src/lib/canvasArtParts.ts");
const { planRegions, prepareUnderpaint, repairedBody, repairPrompt } = load("src/lib/canvasPartRepair.ts");
const plan = {
  body: "Metal housing with blue hinges",
  parts: [{ name: "Panel", polygon: [[0, 0], [350, 0], [350, 1000], [0, 1000]], reveal: "Blue hinge surface" }],
};

function panel(width = 80, height = 40) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y=5; y<height-5; y++) for (let x=5; x<width-5; x++) {
    const rgba = x < .4 * width ? [180, 40, 20, 255] : [40, 50, 190, 255];
    if (y===5) rgba[3] = 151;
    data.set(rgba, 4*(y*width+x));
  }
  return {width,height,data};
}

test("vision sends a real image only to the current local execution model without tools", async () => {
  const config = createDefaultAppConfig();
  config.local.model = "my-visual-engine";
  config.local.endpoint = "http://[::1]:8080/v1";
  config.local.imageModel = "/separate/picture";
  const png = "data:image/png;base64,AA==";
  const signal = new AbortController().signal;
  const stream = {
    resolveJsonObjectOutputOptions: () => ({}),
    async streamChatCompletion(messages, settings, _cb, requestSignal, tools) {
      assert.deepEqual(tools, []);
      assert.equal(requestSignal,signal);
      assert.equal(settings.model, config.local.model);
      assert.equal(messages.length,2);
      assert.equal(messages[1].content[0].image_url.url, png);
      assert.match(messages[1].content[1].text,/detachable panel/);
      assert.ok(!JSON.stringify(messages).includes(config.local.imageModel));
      return { content: JSON.stringify(plan) };
    }
  };
  assert.deepEqual(await inspectParts(config,png,"detachable panel",signal,false,stream),plan);
  config.activeProfile = "cloud";
  await assert.rejects(inspectParts(config,png,"",signal,false,stream),/local vision/);
  config.activeProfile = "local";
  for(const endpoint of ["https://example.com", "http://localhost.evil.test", "http://key@127.0.0.1:42", "not valid"]) {
    config.local.endpoint = endpoint;
    assert.ok(visionUnavailable(config,true));
    await assert.rejects(inspectParts(config,png,"",signal,false,stream),/loopback/);
  }
  await assert.rejects(inspectParts(config,png,"",AbortSignal.abort(),false,stream),{name:"AbortError"});
});

test("empty and out of bounds model output fails closed without guessing parts",()=>{
  for (const invalid of ["null", "[]", "{}", "invalid", JSON.stringify({...plan,parts:[]}),
    JSON.stringify({...plan,parts:[{...plan.parts[0], polygon:[[0,1],[3,4],[999,1001]]}]})]) {
    assert.throws(()=>parsePlan(invalid,false),/No valid parts/);
  }
});

test("colour-boundary fit follows the image at different scales, exact manual masks remain available",()=>{
  for (const [width,height] of [[80,40],[120,60]]) {
    const source=panel(width,height);
    const regions=planRegions(plan,width,height);
    const manual=mapParts(source,regions);
    const auto=mapParts(source,regions,true);
    assert.equal(manual.owner[width*10+Math.floor(width*.37)],0);
    assert.equal(auto.owner[width*10+Math.floor(width*.37)],1);
    assert.equal(auto.owner[width*10+Math.floor(width*.42)],0);
    assert.equal(auto.counts[0]+auto.counts[1],(width-10)*(height-10));
  }
});

test("new model paint can only appear underneath a fully opaque selected pixel",()=>{
  const source=panel(), original=source.data.slice(), regions=planRegions(plan,source.width,source.height);
  const map=mapParts(source,regions,true), under=prepareUnderpaint(source,map);
  assert.ok(under.count>0);
  assert.match(repairPrompt(plan,under.background),/Blue hinge surface/);
  const candidate=panel();
  for(let i=0;i<candidate.data.length;i+=4) candidate.data.set([90,70,80,255],i);
  const restored=repairedBody(source,map,under,candidate);
  assert.ok(restored.count>0);
  const layer=source.data.slice();
  drawPart(source.data,map,1,layer);
  for(let i=0;i<layer.length;i+=4) {
    if (layer[i+3] && restored.data[i+3]) {
      assert.equal(layer[i+3],255);
      assert.equal(under.mask[i/4],1);
      assert.equal(restored.data[i],90);
    }
    if (layer[i+3]) restored.data.set(layer.subarray(i,i+4),i);
  }
  assert.deepEqual(restored.data,original);
  assert.deepEqual(source.data,original);
  assert.throws(()=>repairedBody(source,map,under,panel(16,20)),/dimensions/);
});

test("floating layers do not create artificial bridges",()=>{
  const source=panel();
  for(let y=0;y<source.height;y++)source.data.fill(0,4*(source.width*y+24),4*(source.width*y+34));
  const regions=planRegions(plan,source.width,source.height);
  assert.equal(prepareUnderpaint(source,mapParts(source,regions,true)).count,0);
});

test("a pixel repair uses binary alpha and only colours already present on the sprite",()=>{
  const source=panel(), regions=planRegions(plan,source.width,source.height);
  const map=mapParts(source,regions,true), under=prepareUnderpaint(source,map);
  const candidate=panel();
  for(let i=0;i<candidate.data.length;i+=4) candidate.data.set([34,50,162,195],i);
  const restored=repairedBody(source,map,under,candidate,true);
  assert.ok(restored.count>0);
  for(let i=0;i<under.mask.length;i++) if(under.mask[i] && restored.data[i*4+3]){
    assert.deepEqual(Array.from(restored.data.subarray(i*4,i*4+4)),[40,50,190,255]);
  }
});

test("a canceled vision reply arriving late cannot advance to drawing",async()=>{
  const config = createDefaultAppConfig();
  config.local.endpoint="http://127.0.0.1:1111";
  config.local.model="local-vision";
  const ctl=new AbortController();
  const client={resolveJsonObjectOutputOptions:()=>({}),async streamChatCompletion(){
    ctl.abort();
    return {content:JSON.stringify(plan)};
  }};
  await assert.rejects(inspectParts(config,"data:image/png;base64,AA==","",ctl.signal,false,client),{name:"AbortError"});
});
