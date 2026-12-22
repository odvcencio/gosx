// Types for the parts of the GoSX browser runtime that the docs page scripts
// use. The runtime publishes these; the scripts only read them.

interface GosxHubRecord {
  entry?: { name?: string };
  socket?: WebSocket;
}

interface GosxPageRuntime {
  ready?: boolean;
  hubs?: Map<string, GosxHubRecord>;
  host?: {
    islands?: { dispose?: (id: string) => void };
    events?: { setup?: (root: Element, islandID: string, events: unknown) => unknown };
  };
  islands?: {
    has?: (id: string) => boolean;
    set?: (id: string, record: { component: string; root: Element; listeners: unknown }) => void;
  };
  scene3d?: {
    playTimeline(handle: GosxSceneHandle, timeline: unknown): Promise<GosxPlayback>;
  };
}

interface GosxPlayback {
  paused: boolean;
  timeSeconds: number;
  finished: Promise<{ finished: boolean }>;
  pause(): void;
  resume(): void;
}

interface GosxSceneHandle {
  getFrameStats(): { firstUsableFrameMs: number; completeFrames: number; failedResources: number } | null;
  applyClipFrame(models: { id: string; layers: { index: number; time: number; weight: number; loop: boolean }[] }[]): unknown;
}

interface Window {
  __gosx?: GosxPageRuntime;
  __gosx_hydrate?: (islandID: string, component: string, props: string, program: Uint8Array, format: string) => unknown;
  __gosx_dispose?: (islandID: string) => void;
  __gosx_scene3d_perf?: boolean;
  __gosx_scene3d_webgpu_telemetry?: boolean;
  waterDiagReport?: () => object;
}

// detail is typed per listener because each script reads a different payload.
interface GosxHubEventDetail<Data = unknown> {
  hubName?: string;
  event?: string;
  data?: Data;
}
