// The DOM library does not describe WebGPU; these are the calls made here.
type GpuNavigator = Navigator & {
	gpu?: { requestAdapter?: () => Promise<{ requestDevice(): Promise<{ destroy(): void }> } | null> };
};
type Renderer = "webgpu" | "webgl" | "canvas" | "unsupported";

(() => {
	const scope = document.querySelector("[data-gosx-capability-probe]");
	if (!scope) return;

	const labels: Record<Renderer, string> = {
		webgpu: "WebGPU",
		webgl: "WebGL2",
		canvas: "Canvas2D",
		unsupported: "no supported renderer",
	};
	const output = scope.querySelector("[data-gosx-browser-renderer-label]");
	const select = (renderer: Renderer) => {
		scope.setAttribute("data-gosx-browser-renderer", renderer);
		if (output) output.textContent = labels[renderer];
	};

	async function probe() {
		const gpu = (navigator as GpuNavigator).gpu;
		if (gpu && typeof gpu.requestAdapter === "function") {
			try {
				const adapter = await gpu.requestAdapter();
				if (adapter) {
					const device = await adapter.requestDevice();
					device.destroy();
					select("webgpu");
					return;
				}
			} catch (_) {}
		}

		const canvas = document.createElement("canvas");
		try {
			const gl = canvas.getContext("webgl2");
			if (gl) {
				gl.getExtension("WEBGL_lose_context")?.loseContext();
				select("webgl");
				return;
			}
		} catch (_) {}

		try {
			if (canvas.getContext("2d")) {
				select("canvas");
				return;
			}
		} catch (_) {}
		select("unsupported");
	}

	const start = () => probe().catch(() => select("unsupported"));
	if (typeof window.requestIdleCallback === "function") {
		window.requestIdleCallback(start, { timeout: 1500 });
	} else {
		window.setTimeout(start, 1);
	}
})();
