(()=>{
const D=document,m=matchMedia,t=Array.from(D.scripts).find(s=>s.dataset.gosxScene3dWebgpuUrl),n=Object(navigator),d=n.deviceMemory,c=n.hardwareConcurrency,x=D.currentScript,
low=!x?.dataset.webgpu&&(n.connection?.saveData||m("(prefers-reduced-data:reduce)").matches||
!m("(pointer:fine)").matches&&m("(any-pointer:coarse)").matches&&(!d||d<=4&&c>0&&c<=4)),
k="gosxScene3d"+(!Object(globalThis).__gosx_scene3d_force_webgl&&n.gpu?.requestAdapter&&!low?"Webgpu":"Webgl"),href=t?.dataset[k+"Url"];
if(!href)return;
D.head.append(Object.assign(D.createElement("link"),{rel:"preload",as:"script",crossOrigin:"anonymous",referrerPolicy:"no-referrer",href,integrity:t.dataset[k+"Integrity"]||"",nonce:x?.nonce||""}));
})();
