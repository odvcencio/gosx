(() => {
const q=s=>matchMedia(s).matches,n=navigator,d=n.deviceMemory,c=n.hardwareConcurrency,x=document.currentScript,
g=n.gpu?.requestAdapter&&(x?.dataset.webgpu||!(n.connection?.saveData||q("(prefers-reduced-data:reduce)")||
!q("(pointer:fine)")&&q("(any-pointer:coarse)")&&(!d||d<=4&&c>0&&c<=4))),
k="gosxScene3d"+(g?"Webgpu":"Webgl"),w=g?"webgpu.":"webgl.";
for(const{dataset:a}of document.scripts){const p=a.gosxScene3dFilesUrl?.split(",")||[],m=p.find(s=>s.startsWith(w)),href=a[k+"Url"]??(m&&p[0]+m);
if(href)document.head.append(Object.assign(document.createElement("link"),{rel:"preload",as:"script",crossOrigin:"anonymous",referrerPolicy:"no-referrer",href,integrity:a[k+"Integrity"]||"",nonce:x?.nonce||""}))}
})();
