export interface FrameEnvelope<T = unknown> {
  type: "frame";
  sequence: number;
  timestamp: number;
  payload: T;
}

export interface ResizeEnvelope {
  type: "resize";
  width: number;
  height: number;
  pixelRatio: number;
}

export interface InputEnvelope<T = unknown> {
  type: "input";
  event: string;
  payload: T;
}

export interface ControlEnvelope<T = unknown> {
  type: "control";
  command: string;
  payload?: T;
}

export interface FrameAckEnvelope {
  type: "frame-ack";
  sequence: number;
}

export interface WorkerDisposedEnvelope {
  type: "disposed";
}

export type OffscreenWorkerEnvelope = FrameEnvelope | ResizeEnvelope | InputEnvelope | ControlEnvelope;
export type OffscreenWorkerResponse = FrameAckEnvelope | WorkerDisposedEnvelope;
export type OffscreenWorkerMessage = OffscreenWorkerEnvelope | OffscreenWorkerResponse;

export interface WorkerPort {
  postMessage(message: OffscreenWorkerEnvelope, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  terminate?(): void;
}

export interface OffscreenWorkerTransportOptions {
  terminateOnDispose?: boolean;
}

type QueuedFrame<T> = { message: FrameEnvelope<T>; transfer: Transferable[] };

/** Main-thread transport with a one-frame in-flight window and newest-frame queue. */
export class OffscreenWorkerTransport {
  private sequence = 0;
  private inFlight: number | null = null;
  private pendingFrame: QueuedFrame<unknown> | null = null;
  private disposed = false;
  private readonly onMessage = (event: MessageEvent<unknown>): void => this.receive(event.data);
  private readonly worker: WorkerPort;
  private readonly options: OffscreenWorkerTransportOptions;

  constructor(worker: WorkerPort, options: OffscreenWorkerTransportOptions = {}) {
    this.worker = worker;
    this.options = options;
    worker.addEventListener("message", this.onMessage);
  }

  sendFrame<T>(payload: T, timestamp = Date.now(), transfer: Transferable[] = []): number | null {
    if (this.disposed) return null;
    const frame: QueuedFrame<T> = {
      message: { type: "frame", sequence: ++this.sequence, timestamp, payload },
      transfer,
    };
    if (this.inFlight !== null) this.pendingFrame = frame;
    else this.postFrame(frame);
    return frame.message.sequence;
  }

  sendResize(width: number, height: number, pixelRatio = 1): boolean {
    return this.post({ type: "resize", width, height, pixelRatio });
  }

  sendInput<T>(event: string, payload: T): boolean {
    return this.post({ type: "input", event, payload });
  }

  sendControl<T>(command: string, payload?: T): boolean {
    return this.post({ type: "control", command, payload });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingFrame = null;
    try { this.worker.postMessage({ type: "control", command: "dispose" }); } catch (_) {}
    this.worker.removeEventListener("message", this.onMessage);
    if (this.options.terminateOnDispose) this.worker.terminate?.();
    this.inFlight = null;
  }

  private post(message: OffscreenWorkerEnvelope): boolean {
    if (this.disposed) return false;
    this.worker.postMessage(message);
    return true;
  }

  private postFrame<T>(frame: QueuedFrame<T>): void {
    this.inFlight = frame.message.sequence;
    try {
      this.worker.postMessage(frame.message, frame.transfer);
    } catch (error) {
      this.inFlight = null;
      throw error;
    }
  }

  private receive(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const message = value as Partial<OffscreenWorkerResponse>;
    if (message.type === "disposed") {
      this.dispose();
      return;
    }
    if (message.type !== "frame-ack" || message.sequence !== this.inFlight) return;
    this.inFlight = null;
    const next = this.pendingFrame;
    this.pendingFrame = null;
    if (next && !this.disposed) this.postFrame(next);
  }
}
