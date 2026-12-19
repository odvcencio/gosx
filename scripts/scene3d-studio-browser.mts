// Run against a temporary project. Captures use the embedded Studio and the
// production scene chunks. No developer project is modified by this probe.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { openSceneBrowser, software } from "./scene3d-browser.mts";
import { serveScene, waitForScene } from "./scene3d-test-route.mts";

const out = process.argv.find((arg: string) => arg.startsWith("--out="))?.slice(6);
if (out) fs.mkdirSync(out, { recursive: true });
const root = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-studio-"));
const fixture = 'package example\nvar model = Mesh{ID: "target", Roughness: 0.45, Color: "#D67B42"}\n';
const file = path.join(root, "scene.go");
fs.mkdirSync(path.join(root,"public"));
fs.writeFileSync(file, fixture);
const bin = process.env.GOSX_STUDIO_SERVER || path.join(root, "studio");
if (!process.env.GOSX_STUDIO_SERVER) execFileSync("go", ["build", "-o", bin, "./dev/testdata/studio"]);
const child = spawn(bin, [root], {stdio:["ignore", "pipe", "inherit"]});
const closed = once(child, "close");
const errors: string[] = [];
let browser: any, page: any;
const shot = async (name: string) => {
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  if (out) await page.screenshot({path:path.join(out,name+".png"), animations:"disabled",fullPage:false});
};
try {
  const line = await Promise.race([once(child.stdout!, "data"),closed.then(()=>{throw Error("dev server exited");})]);
  const origin = line[0].toString().trim(), url = origin+"/gosx/dev/studio";
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  browser = await openSceneBrowser();
  const context=await browser.newContext({viewport:{width:1280,height:800},deviceScaleFactor:1,acceptDownloads:true});
  page=await context.newPage();
  page.setDefaultTimeout(12000);
  page.on("pageerror",(err:Error)=>errors.push(err.message));
  page.on("console",(msg:any)=>{if(msg.type()==="error")errors.push(msg.text().slice(0,400));});
  await serveScene(page,origin,"/study",{
    width:480,height:360,inspector:true,
    camera:{x:0,y:0,z:6,fov:60,near:.1,far:100},
    lights:[{id:"key",kind:"directional",directionX:-.2,directionY:-.3,directionZ:-1,intensity:2}],
    objects:[{id:"target",name:"Copper",kind:"box",material:"standard",size:2,color:"#D67B42",metalness:.4,roughness:.45}],
  });
  const status=()=>page.locator("#status").textContent();
  const weave = "/gosx/dev/studio/copper-weave.webp";
  let requests = 0;
  page.on("request", (request:any) => { if (new URL(request.url()).pathname === weave) requests++; });
  await page.goto(url);
  await page.waitForFunction(()=>document.getElementById("counts")?.textContent?.includes("triangles"));
  const drawOK=await page.evaluate(()=>{
    const canvas=document.querySelector("#stage") as HTMLCanvasElement;
    return {webgl:canvas.getContext("webgl2")?.getError(),width:canvas.width,height:canvas.height};
  });
  assert.equal(drawOK.webgl,0);
  await shot("studio-desktop");
  assert.equal(requests,0,"sample stays off the initial route");
  await page.setViewportSize({width:1280,height:535});
  await page.locator("#params").evaluate((el:HTMLElement)=>{el.scrollTop=el.scrollHeight;});
  await shot("studio-scrolled");
  await page.setViewportSize({width:1280,height:800});
  const field=page.locator('input[aria-label="Roughness"]');
  await field.fill("0.57"); await field.press("Tab");
  await page.click("#undo"); assert.equal(await field.inputValue(),"0.33");
  await page.click("#redo"); assert.equal(await field.inputValue(),"0.57");
  await page.click("#save");
  assert.match(await status(),/saved/);
  await page.reload();
  await page.waitForFunction(()=>document.getElementById("status")?.textContent==="Session restored");
  assert.equal(await field.inputValue(),"0.57");
  await page.click('button[data-mode="material"]');
  await page.waitForFunction(()=>document.getElementById("shaderStatus")?.textContent?.includes("Compiled"));
  await page.waitForFunction(() => document.querySelectorAll(".sg-wire").length === 6);
  const sizes = await page.evaluate(() => {
    const canvas = document.querySelector("#preview") as HTMLCanvasElement;
    return [canvas.width, canvas.height, canvas.clientWidth, canvas.clientHeight];
  });
  assert.ok(sizes.every((v: number) => v > 0) && Math.abs(sizes[0]/sizes[1] - sizes[2]/sizes[3]) < .01, String(sizes));
  await shot("studio-graph");
  await page.click("#language");
  assert.match(await page.locator("#code").inputValue(),/fn gosxSurface/);
  await page.click('button[data-mode="scene"]');
  await page.selectOption("#view","Wireframe");
  await page.selectOption("#view","Shaded");
  await page.click("#fit");
  await page.getByTitle("Woven leather",{exact:true}).click();
  await page.waitForFunction(()=>document.getElementById("status")?.textContent?.includes("copper-weave.webp"));
  assert.equal(requests,1);
  assert.equal(await field.inputValue(),"0.52");
  await page.waitForFunction(()=>(document.getElementById("stage")?.clientWidth ?? 0) > 0);
  await shot("studio-leather");
  await page.getByText("Clear texture").click();
  const ply="ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n1 1 0\n2 0 0\n";
  await page.locator("#files").setInputFiles({name:"sample.ply",mimeType:"application/octet-stream",buffer:Buffer.from(ply)});
  await page.waitForFunction(()=>document.getElementById("counts")?.textContent?.includes("3 points"));
  await page.getByText("Brighten selection").click();
  const download=page.waitForEvent("download");
  await page.getByText("Export preview as PLY").click();
  const item=await download;
  assert.equal(item.suggestedFilename(),"selection.ply");
  assert.ok(fs.statSync(await item.path()).size>100);
  await page.click("#detach");
  await page.setViewportSize({width:390,height:844});
  await shot("studio-mobile");
  await page.click('button[data-pane="properties"]');
  await shot("studio-mobile-inspector");
  await page.click('button[data-pane="stage"]');
  await page.setViewportSize({width:1280,height:800});
  await page.goto(url+"?project=/study&file=scene.go");
  await page.waitForFunction(()=>document.getElementById("status")?.textContent?.startsWith("Connected to"));
  const frame=page.frames().find((f:any)=>f.url()===origin+"/study");
  assert.ok(frame,"Missing project frame");
  const adapter=await waitForScene(frame);
  assert.equal(adapter.renderer,"webgpu");
  assert.ok(!adapter.fallback);
  if(!software) {assert.ok(adapter.name);assert.doesNotMatch(adapter.name,/swiftshader|software|llvmpipe/i);}
  await field.fill("0.61");await field.press("Tab");
  await frame.waitForFunction(()=>{
    const state=(document.getElementById("scene") as any).__gosxScene3DState;
    return [...state.objects.values()].some((o:any)=>Math.abs(o.roughness-.61)<1e-5);
  });
  await page.click("#save");await page.click("#accept");
  await page.waitForFunction(()=>document.getElementById("status")?.textContent==="Source and session saved");
  assert.match(fs.readFileSync(file,"utf8"),/Roughness:\s*0\.61\b/);
  await page.click('button[data-mode="frame"]');
  await page.waitForSelector(".pf-dock");
  await shot("studio-frame");
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({software,adapter,drawOK,checks:["undo","redo","reload","graph","wgsl","texture","ply","mobile","runtime","source","frame"]}));
} catch (err) {
  if(page) {
    await shot("studio-failure").catch(()=>{});
    console.error(await page.evaluate(()=>["status","load","alert","shaderStatus"].map(k=>document.getElementById(k)?.textContent)).catch(()=>[]));
  }
  console.error(errors);throw err;
} finally {
  await browser?.close();
  child.kill("SIGTERM");await closed;
  fs.rmSync(root,{recursive:true,force:true});
}
