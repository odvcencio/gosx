export interface OffscreenCanvasLike {
  width: number;
  height: number;
  getContext?(kind: string, options?: unknown): unknown;
}

export interface OffscreenWorkerRunnerPort {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener?(type: "message", listener: (event: { data: unknown }) => void): void;
}

export interface OffscreenWorkerRunnerOptions<TRenderer = unknown> {
  createRenderer?: (canvas: OffscreenCanvasLike, options: unknown) => TRenderer | Promise<TRenderer>;
  renderFrame?: (renderer: TRenderer | null, canvas: OffscreenCanvasLike, frame: { sequence: number; timestamp: number; payload: unknown }) => unknown | Promise<unknown>;
  resize?: (renderer: TRenderer | null, canvas: OffscreenCanvasLike, size: { width: number; height: number; pixelRatio: number }) => unknown | Promise<unknown>;
  input?: (renderer: TRenderer | null, event: string, payload: unknown) => unknown | Promise<unknown>;
  control?: (renderer: TRenderer | null, command: string, payload: unknown) => unknown | Promise<unknown>;
  dispose?: (renderer: TRenderer | null, canvas: OffscreenCanvasLike | null) => unknown | Promise<unknown>;
}

export interface OffscreenWorkerRunner {
  handleMessage(message: unknown): Promise<void>;
  dispose(): Promise<void>;
  isInitialized(): boolean;
  isDisposed(): boolean;
}

/** Install the message loop used by an OffscreenCanvas worker entry point. */
export function createOffscreenWorkerRunner<TRenderer = unknown>(
  port: OffscreenWorkerRunnerPort,
  options: OffscreenWorkerRunnerOptions<TRenderer> = {},
): OffscreenWorkerRunner {
  let canvas: OffscreenCanvasLike | null = null;
  let renderer: TRenderer | null = null;
  let initialized = false;
  let disposed = false;
  let queue = Promise.resolve();

  const reportError = (error: unknown, phase: string, sequence?: number): void => {
    const value = error && typeof error === "object" ? error as { name?: unknown; message?: unknown; stack?: unknown } : null;
    const message = value?.message === undefined ? String(error) : String(value.message);
    try {
      port.postMessage({
        type: "error",
        phase,
        ...(sequence === undefined ? {} : { sequence }),
        error: {
          name: value?.name === undefined ? "Error" : String(value.name),
          message,
          ...(value?.stack === undefined ? {} : { stack: String(value.stack) }),
        },
      });
    } catch (_postError) {
      // A failed postMessage must not escape the worker event listener.
    }
  };

  const post = (message: unknown): void => {
    try { port.postMessage(message); } catch (error) { reportError(error, "post-message"); }
  };

  const release = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    try {
      if (options.dispose) await options.dispose(renderer, canvas);
      else if (renderer && typeof (renderer as any).dispose === "function") await (renderer as any).dispose();
    } catch (error) {
      reportError(error, "dispose");
    } finally {
      renderer = null;
      canvas = null;
      post({ type: "disposed" });
    }
  };

  const dispatch = async (message: any): Promise<void> => {
    if (!message || typeof message !== "object" || typeof message.type !== "string") return;
    if (message.type === "control" && message.command === "dispose") {
      await release();
      return;
    }
    if (disposed) return;

    try {
      switch (message.type) {
        case "init": {
          if (initialized) throw new Error("offscreen worker is already initialized");
          if (!message.canvas || typeof message.canvas !== "object") throw new TypeError("init requires a transferred OffscreenCanvas");
          canvas = message.canvas as OffscreenCanvasLike;
          renderer = options.createRenderer ? await options.createRenderer(canvas, message.options) : null;
          initialized = true;
          post({ type: "ready" });
          return;
        }
        case "frame": {
          if (!initialized || !canvas) throw new Error("frame received before init");
          if (!Number.isFinite(message.sequence)) throw new TypeError("frame sequence must be a finite number");
          const frame = { sequence: message.sequence, timestamp: Number(message.timestamp) || 0, payload: message.payload };
          if (options.renderFrame) await options.renderFrame(renderer, canvas, frame);
          else if (renderer && typeof (renderer as any).render === "function") await (renderer as any).render(frame.payload, frame.timestamp);
          post({ type: "frame-ack", sequence: frame.sequence });
          return;
        }
        case "resize": {
          if (!initialized || !canvas) throw new Error("resize received before init");
          const size = {
            width: Math.max(0, Math.floor(Number(message.width) || 0)),
            height: Math.max(0, Math.floor(Number(message.height) || 0)),
            pixelRatio: Number.isFinite(message.pixelRatio) && message.pixelRatio > 0 ? message.pixelRatio : 1,
          };
          canvas.width = Math.round(size.width * size.pixelRatio);
          canvas.height = Math.round(size.height * size.pixelRatio);
          if (options.resize) await options.resize(renderer, canvas, size);
          else if (renderer && typeof (renderer as any).resize === "function") await (renderer as any).resize(size.width, size.height, size.pixelRatio);
          return;
        }
        case "input": {
          if (!initialized) throw new Error("input received before init");
          if (options.input) await options.input(renderer, String(message.event || ""), message.payload);
          return;
        }
        case "control": {
          if (!initialized) throw new Error("control received before init");
          if (options.control) await options.control(renderer, String(message.command || ""), message.payload);
          else if (renderer && typeof (renderer as any).control === "function") await (renderer as any).control(message.command, message.payload);
          return;
        }
        default:
          reportError(new Error("unsupported worker message type: " + message.type), "message");
      }
    } catch (error) {
      reportError(error, message.type, message.type === "frame" && Number.isFinite(message.sequence) ? message.sequence : undefined);
    }
  };

  const handleMessage = (message: unknown): Promise<void> => {
    queue = queue.then(() => dispatch(message)).catch((error) => { reportError(error, "message-loop"); });
    return queue;
  };
  const onMessage = (event: { data: unknown }): void => { void handleMessage(event?.data); };
  port.addEventListener("message", onMessage);

  return {
    handleMessage,
    dispose: release,
    isInitialized: () => initialized,
    isDisposed: () => disposed,
  };
}

/** Attach a runner to a WorkerGlobalScope-like object and return its lifecycle API. */
export function installOffscreenWorkerSelf<TRenderer = unknown>(
  workerSelf: OffscreenWorkerRunnerPort = globalThis as unknown as OffscreenWorkerRunnerPort,
  options: OffscreenWorkerRunnerOptions<TRenderer> = {},
): OffscreenWorkerRunner {
  return createOffscreenWorkerRunner(workerSelf, options);
}

// This module can also be used directly as a module-worker entry point. It only
// self-installs in worker realms, never when imported by the main window.
const workerGlobal = globalThis as unknown as { WorkerGlobalScope?: unknown; self?: unknown; postMessage?: unknown; addEventListener?: unknown };
if (typeof workerGlobal.WorkerGlobalScope === "function" && workerGlobal.self instanceof (workerGlobal.WorkerGlobalScope as any)) {
  installOffscreenWorkerSelf(workerGlobal as unknown as OffscreenWorkerRunnerPort);
}
