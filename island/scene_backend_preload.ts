(() => {
const t = Array.from(document.scripts).find(s => s.dataset.gosxScene3dWebgpuUrl), n = Object(navigator), d = n.deviceMemory, c = n.hardwareConcurrency, x = document.currentScript,
low = !x?.dataset.webgpu && (n.connection?.saveData || matchMedia("(prefers-reduced-data:reduce)").matches ||
!matchMedia("(pointer:fine)").matches && matchMedia("(any-pointer:coarse)").matches && (!d || d <= 4 && c > 0 && c <= 4)),
k = "gosxScene3d" + (n.gpu?.requestAdapter && !low ? "Webgpu" : "Webgl"), href = t?.dataset[k + "Url"];
if (!href) return;
document.head.append(Object.assign(document.createElement("link"), {rel:"preload",as:"script",crossOrigin:"anonymous",referrerPolicy:"no-referrer",href,integrity:t.dataset[k+"Integrity"]||"",nonce:x?.nonce||""}));
})();
