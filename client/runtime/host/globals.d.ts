// Type-only browser and bundle-scope contracts for the host strict program.
// host-compat installs the core namespaces and shims before readers run.
// Feature-owned members remain optional until their chunks have loaded.

interface GoSXHostIssue {
  scope?: string;
  type?: string;
  source?: string;
  ref?: string;
  message?: string;
  error?: unknown;
  fallback?: string;
  operation?: string;
  [detail: string]: unknown;
}

type GoSXHostRequest = (input: RequestInfo | URL, init?: RequestInit & { csrf?: boolean }) => Promise<Response>;
type GoSXHostRoot = Element | Document | DocumentFragment;
type GoSXHostDispose = (id: string) => void;
type GoSXHostMount = (root?: GoSXHostRoot) => unknown;

// host/compatibility.ts:40-81 owns the allowlist; each value is installed by
// the corresponding host module through compatibility.install.
interface GoSXCompatibilityGlobals {
  __gosx_apply_patches: (islandID: string, patchesJSON: string) => void;
  __gosx_apply_scene_command_scripts: GoSXHostMount;
  __gosx_bootstrap_page: (reuseEngineIDs?: Set<string>) => Promise<void>;
  __gosx_current_event: Event;
  __gosx_current_handler: Element;
  __gosx_declarative_actions: GoSXHostActions;
  __gosx_declarative_regions: GoSXHostRegions;
  __gosx_disconnect_hub: GoSXHostDispose;
  __gosx_dispose_compute_island: GoSXHostDispose;
  __gosx_dispose_controller: GoSXHostDispose;
  __gosx_dispose_declarative_regions: (root?: GoSXHostRoot, options?: { includeRoot?: boolean }) => void;
  __gosx_dispose_engine: GoSXHostDispose;
  __gosx_dispose_island: GoSXHostDispose;
  __gosx_dispose_page: (reuseEngineIDs?: Set<string>, nextDoc?: Document) => Promise<void>;
  __gosx_dispose_runtime_content: (root: GoSXHostRoot, options?: { includeRoot?: boolean }) => void;
  __gosx_dispose_runtime_surfaces: (root?: GoSXHostRoot) => void;
  __gosx_engine_frame: (id: string) => unknown;
  __gosx_loaded_scripts: Map<string, Promise<unknown>>;
  __gosx_mount_declarative_regions: GoSXHostMount;
  __gosx_mount_runtime_content: GoSXHostMount;
  __gosx_mount_runtime_surfaces: GoSXHostMount;
  __gosx_mount_stream_templates: GoSXHostMount;
  __gosx_page_cache: Map<string, Promise<{ html: string; url: string; fetchID: number }> & { __gosxCachedAt?: number }>;
  __gosx_page_nav: GoSXHostNavigation;
  __gosx_reconcile_runtime_content: (target: Element, updater: () => unknown, options?: { includeRoot?: boolean }) => boolean;
  __gosx_register_runtime_surface: (name: string, factory: GoSXHostSurfaceFactory) => GoSXHostSurfaceFactory | null;
  __gosx_relay_configure: (configs: GoSXHostRelayConfig[]) => void;
  __gosx_relay_enabled: boolean;
  __gosx_relay_flush_inbound: () => void;
  __gosx_relay_register_peer: (target: Window, origin?: string | null) => void;
  __gosx_relay_send: (name: string, valueJSON: string) => void;
  __gosx_replace_runtime_content: (target: Element, html: string) => boolean;
  __gosx_replace_runtime_fragment: (target: Element, fragment: DocumentFragment) => boolean;
  __gosx_reusable_engines: (nextDoc: Document) => Promise<Set<string>>;
  __gosx_runtime_dom: GoSXHostDOM;
  __gosx_runtime_surface_factories: Record<string, GoSXHostSurfaceFactory>;
  __gosx_runtime_surfaces: Map<Element, unknown>;
  __gosx_stream_templates: GoSXHostStream;
  __gosx_stripe: unknown;
  __gosx_submit_action: (action: string, fields?: FormData | URLSearchParams | Record<string, unknown> | [string, unknown][], options?: { root?: Element; method?: string; queue?: boolean; keepForm?: boolean; csrfToken?: string }) => HTMLFormElement & { __gosxSubmitPromise: Promise<unknown> };
}

interface GoSXHostCompatibility {
  metadata: Map<string, { name: string; owner: string; removeAfter: string }>;
  install<K extends keyof GoSXCompatibilityGlobals>(name: K, value: GoSXCompatibilityGlobals[K]): GoSXCompatibilityGlobals[K];
  read<K extends keyof GoSXCompatibilityGlobals>(name: K): GoSXCompatibilityGlobals[K] | undefined;
  clear(name: keyof GoSXCompatibilityGlobals): void;
  forward(name: keyof GoSXCompatibilityGlobals, args?: IArguments | unknown[]): unknown;
}

interface GoSXHostDOM {
  mount?: GoSXHostMount;
  dispose?: (root: GoSXHostRoot, options?: { includeRoot?: boolean }) => void;
  replace: GoSXCompatibilityGlobals["__gosx_replace_runtime_content"];
  replaceFragment: GoSXCompatibilityGlobals["__gosx_replace_runtime_fragment"];
  reconcile: GoSXCompatibilityGlobals["__gosx_reconcile_runtime_content"];
  scope?: (root: GoSXHostRoot, parentSignal?: AbortSignal | null) => GoSXHostDOMScope;
  _lifecycleDepth?: number;
  beginTransaction?: () => void;
  endTransaction?: () => void;
  inTransaction?: () => boolean;
}

// host/dom.ts:88-115 and host/facade.ts:29-209 install scoped services.
interface GoSXHostDOMScope {
  root: GoSXHostRoot;
  signal: AbortSignal | null;
  listen(target: EventTarget, type: string, listener: EventListener, options?: boolean | AddEventListenerOptions): () => void;
  on: GoSXHostDOMScope["listen"];
  query(selector: string): Element | null;
  queryAll(selector: string): Element[];
  contains(node: Node): boolean;
  own(node: Node, options?: { remove?: boolean }): () => void;
  portal: GoSXHostDOMScope["own"];
  dispatch(type: string, detail?: unknown): void;
  dispose(): void;
  abort(): void;
}
interface GoSXHostTransportScope {
  request: GoSXHostRequest;
  requestLatest(key: string, input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  cancelRequest(key: string): void;
  json(response: Response): Promise<unknown>;
  requestJSON(input: RequestInfo | URL, init?: RequestInit): Promise<{ response: Response; data: unknown }>;
  dispose(): void;
}
interface GoSXHostSchedulerScope {
  schedule(key: string, callback: () => void, delay?: number): () => void;
  cancel(key: string): void;
  cancelSchedule(key: string): void;
  frame(key: string, callback: FrameRequestCallback): () => void;
  cancelFrame(key: string): void;
  cancelAll(): void;
  dispose(): void;
}

interface GoSXHostRegions {
  mount: GoSXHostMount;
  dispose: (root?: GoSXHostRoot, options?: { includeRoot?: boolean }) => unknown;
  refresh?: (element: Element) => Promise<unknown>;
  invalidateTags?: (tags: string[]) => unknown;
}

interface GoSXHostActions {
  parse?: (spec: string, fallbackMethod?: string) => { method: string; url: string } | null;
}

interface GoSXHostNavigation {
  navigate: (url: string, options?: unknown) => Promise<unknown>;
  submitAction?: GoSXCompatibilityGlobals["__gosx_submit_action"];
  getState?: () => { phase: string; currentURL: string; pendingURL: string };
  getFetchEpoch?: () => number;
  refresh?: (options?: unknown) => unknown;
  refreshState?: (options?: unknown) => unknown;
  revalidate?: (options?: unknown) => unknown;
  transfer?: unknown;
  debugCueLog?: () => { cue: string; at: number }[];
  debugWatchActive?: (key: string) => boolean;
  debugParseLiveBindPairs?: (spec: string) => { target: string; key: string }[];
}

type GoSXHostSurfaceFactory = (context: unknown) => unknown;
interface GoSXHostSurfaces {
  mount: GoSXHostMount;
  dispose: (root?: GoSXHostRoot) => unknown;
  register?: GoSXCompatibilityGlobals["__gosx_register_runtime_surface"];
  factories?: Record<string, GoSXHostSurfaceFactory>;
  mounts?: Map<Element, unknown>;
}

interface GoSXHostStream {
  mount?: GoSXHostMount;
  consume?: GoSXHostMount;
  observe?: (root?: GoSXHostRoot) => () => void;
}

// navigation.ts:4361-4403 passes a different dependency object to each chunk.
interface GoSXHostNavigationShared {
  AUTOSCROLL_TICK_MS: number;
  FORM_PENDING_ATTR: string;
  FORM_STATE_ATTR: string;
  addManagedClass(node: Element, name: string): void;
  removeManagedClass(node: Element, name: string): void;
  announceNavigation(message: string): void;
  captureManagedFormState(form: Element): { pending: string | null; state: string | null };
  restoreManagedFormState(form: Element, state: { pending: string | null; state: string | null }): void;
  setManagedFormPending(form: Element): void;
  collectElements(root: GoSXHostRoot, predicate?: (node: HTMLElement) => boolean): HTMLElement[];
  dispatchManagedEvent(type: string, init?: EventInit & { detail?: unknown }): void;
  focusElement(node: HTMLElement, preventScroll?: boolean): void;
  gestureInUse(): boolean;
  navigationURLParts(value: string): { protocol: string; origin: string; path: string; search: string; hash: string; href: string } | null;
  normalizeTextValue(value: unknown): string;
  reportNavigationFailure(operation: string, error: unknown, fields?: Record<string, unknown>): void;
  suspendRevalidation(): () => void;
  windowLocationHref(): string;
  toArray<T>(list: ArrayLike<T> | null | undefined): T[];
}
interface GoSXHostNavigationCompanionAPIs {
  cues: {
    audioCueMixer(): { context(): AudioContext | null; input(name: string): AudioNode | null } | null;
    cueContextForPlayback(): AudioContext | null;
  };
  countdown: {
    AUDIO_CUE_NAMES: Record<string, boolean>;
    COUNTDOWN_ATTR: string;
    COUNTDOWN_THEN_ATTR: string;
    countdownTarget(root: Element): number | null | undefined;
    findCountdownRootElements(): HTMLElement[];
    isValidCountdownWarnClassToken(token: string): boolean;
    playCountdownCue(name: string): void;
    reportNavigationFailure: GoSXHostNavigationShared["reportNavigationFailure"];
    requestCountdownRevalidation(onError: (error: unknown) => void): boolean;
    retargetCountdownRoot(root: Element, instant?: number | string): boolean;
    setElementClassActive(el: Element, name: string, active: boolean): void;
    toArray<T>(list: ArrayLike<T> | null | undefined): T[];
    windowLocationHref(): string;
  };
  reorder: GoSXHostNavigationShared & {
    REORDER_HANDLE_ATTR: string;
    REORDER_ITEM_ATTR: string;
    csrfTokenFromElement(element: Element): string;
    csrfTokenFromMeta(): string;
    gosxRuntimeRequest: GoSXHostRequest;
    isReorderContainer(node: unknown): boolean;
    parseJSONResponse(response: Response): Promise<unknown>;
    reorderAutoScrollDelta(y: number, rect: DOMRect): number;
    reorderContainerFromItem(item: Element): HTMLElement | null;
    reorderHandleForTarget(target: EventTarget | null): { handle: HTMLElement; item: HTMLElement; container: HTMLElement } | null;
    reorderItemFromHandle(handle: Element): HTMLElement | null;
    reorderItems(container: Element): HTMLElement[];
    reorderTargetIndex(y: number, rects: { top: number; height: number }[]): number;
  };
  transfer: GoSXHostNavigationShared & {
    AUTOSCROLL_EDGE_PX: number;
    AUTOSCROLL_MAX_PX: number;
    TRANSFER_HANDLE_ATTR: string;
    autoScrollAxisDelta(pointer: number, start: number, end: number, edge: number, max: number): number;
    isSameOriginNavigation(value: string, base: string): boolean;
    isTransferRoot(node: unknown): boolean;
    managedActionFailed(response: Response, result: unknown): boolean;
    submitAction: GoSXCompatibilityGlobals["__gosx_submit_action"];
    transferAvailableTargets(root: Element, source: Element): HTMLElement[];
    transferNodeDisabled(node: Element, target: boolean): boolean;
    transferResolvedSource(target: EventTarget | null): { handle: HTMLElement; source: HTMLElement; root: HTMLElement } | null;
    transferSourceID(source: Element): string;
    transferSources(root: Element): HTMLElement[];
    transferTargetAtPoint(root: Element, x: number, y: number, source: Element): HTMLElement | null;
    transferTargetID(target: Element): string;
  };
}

interface GoSXHostIslandRecord {
  root: Element;
  listeners?: { target?: EventTarget; type: string; listener: EventListener; capture?: boolean }[];
  disposed?: boolean;
  hydrated?: boolean;
  entry?: unknown;
  aot?: unknown;
}
interface GoSXHostEngineRecord {
  component?: string;
  mount: HTMLElement;
  disposed: boolean;
  moduleRecord?: { mountedIDs: Set<string> };
  runtime?: { dispose?(): void; frame?(): unknown };
  handle?: { dispose?(): void };
  fallbackSnapshot?: Node[] | null;
}
interface GoSXHostIdentity {
  clientId: string;
  headerName?: string;
  cookieName?: string;
  configKey?: string;
  applyHeaders?(headers?: Record<string, string>): Record<string, string>;
}

// Base motion installs the scheduler and feature registration before optional
// motion/*.ts chunks run (bootstrap-src/06-motion-core.ts:1500-1553).
type GoSXHostMotionValue = number | number[];
interface GoSXHostMotionEase { kind: number; args?: number[] }
interface GoSXHostMotionKey {
  at: number;
  value: GoSXHostMotionValue;
  ease?: GoSXHostMotionEase;
  inTangent?: GoSXHostMotionValue;
  outTangent?: GoSXHostMotionValue;
}
interface GoSXHostMotionTransportState {
  time: number; direction: number; paused: boolean; duration: number;
}
interface GoSXHostMotionAdapter {
  sample(time: number, state: GoSXHostMotionTransportState): void;
  settled?(options?: { timeoutMS: number }): Promise<void>;
  present?(options?: { timeoutMS: number }): Promise<void>;
  invalidate?(reason: string): void;
}
interface GoSXHostMotionTransport {
  state(): GoSXHostMotionTransportState;
  duration(): number;
  suspend(): void;
  pause(): void;
  play(): void;
  seek(at: number | string): void;
  reverse(): void;
  replay(): void;
  restore(state: GoSXHostMotionTransportState): void;
  refresh(): void;
  subscribe(listener: (state: GoSXHostMotionTransportState) => void): () => void;
  attach(adapter: GoSXHostMotionAdapter): () => void;
  settled(options?: { timeoutMS?: number }): Promise<void>;
  dispose(): void;
}
interface GoSXHostMotionTransportOptions {
  durationMs: number | (() => number);
  autoPlay?: boolean;
  labels?: Record<string, number>;
  scenes?: string[];
}
interface GoSXHostMotionScenePlan { sample(progress: number): readonly unknown[] }
interface GoSXHostMotionSceneController {
  sample(progress: number): void;
  setTransition(plan: GoSXHostMotionScenePlan): void;
  settled(): Promise<void>;
  dispose(): void;
}
interface GoSXHostMotionProgram {
  transport?: GoSXHostMotionTransportOptions;
  signals?: { kind: string; id: string; input?: string; frames?: GoSXHostMotionKey[]; arity?: number; interp?: number }[];
  bindings?: {
    target: string; signal: string; selector: string; property: string; unit?: string;
    transition?: { version: number; from: unknown; to: unknown };
  }[];
  svgMorphs?: { signal: string; from: string; to: string }[];
}
interface GoSXHostMotionRecord {
  id: string;
  root: Element;
  adapters: Set<GoSXHostMotionAdapter>;
  stops: (() => void)[];
  signals: Map<string, {
    get(): GoSXHostMotionValue;
    set(value: GoSXHostMotionValue): void;
    subscribe(listener: (value: GoSXHostMotionValue) => void): () => void;
  }>;
  transport?: GoSXHostMotionTransport;
  transportAdapters?: Set<GoSXHostMotionAdapter>;
}
interface GoSXHostMotion {
  mountAll?: GoSXHostMount;
  disposeAll?: GoSXHostMount;
  scheduler: {
    request(callback: (time: number) => void): number;
    cancel(id: number): void;
    addContinuous(callback: (time: number) => boolean): () => void;
    queueWrite(key: unknown, callback: () => void): void;
  };
  reducedMotion(): boolean;
  onReducedMotion(listener: (reduced: boolean) => void): () => void;
  ease(time: number, ease?: GoSXHostMotionEase): number;
  createEasing?(value?: string | GoSXHostMotionEase): (time: number) => number;
  createTrackSampler?(frames: GoSXHostMotionKey[], arity?: number, interp?: number): (input: number, output?: number[]) => GoSXHostMotionValue;
  createTransport?(options: GoSXHostMotionTransportOptions): GoSXHostMotionTransport;
  transport?(target: string | Element | null): GoSXHostMotionTransport | null;
  bindTransportScene?(transport: GoSXHostMotionTransport, mount: Element): () => void;
  createSVGMorph?(from: SVGSVGElement, to: SVGSVGElement, options?: { easing?: string | GoSXHostMotionEase }): { sample(progress: number): void; dispose(): void };
  prepareSceneTransition?(from: unknown, to: unknown): GoSXHostMotionScenePlan;
  bindSceneTransition?(mount: Element, plan: GoSXHostMotionScenePlan): GoSXHostMotionSceneController;
  registerProgramFeature(feature: (record: GoSXHostMotionRecord, spec: GoSXHostMotionProgram) => void, scan?: GoSXHostMount): void;
  mountPrograms: GoSXHostMount;
  _formatStyleValue?: (property: string, value: number[], unit?: string) => string;
  _sceneObjects?: (objects: Record<string, unknown>[], state: { _gosxMotionRuntimeBindings?: Map<unknown, Map<unknown, { binding: { target: string; node: string; property: string }; value: GoSXHostMotionValue }>> }) => Record<string, unknown>[];
  _sceneBinding?: (bundle: { meshObjects?: Record<string, unknown>[] }, binding: { target: string; node: string; property: string }, value: GoSXHostMotionValue, materials?: Map<unknown, unknown>) => void;
}

interface GoSXHostFacade {
  compatibility: GoSXHostCompatibility;
  attributes: { isReservedDispatchName(name: string): boolean };
  patch?: { dispatchOps: number; apply(islandID: string, patches: unknown[]): void; applyJSON: GoSXCompatibilityGlobals["__gosx_apply_patches"]; applyMailbox(islandID: string, bytes: ArrayBuffer | ArrayBufferView): void };
  requests?: { guard?: (policy: { blockedPaths?: string[] }) => { dispose(): void } };
  dom: GoSXHostDOM;
  regions: GoSXHostRegions;
  surfaces: GoSXHostSurfaces;
  lifecycle: {
    bootstrapPage: GoSXCompatibilityGlobals["__gosx_bootstrap_page"];
    disposePage: GoSXCompatibilityGlobals["__gosx_dispose_page"];
    reusableEngines?: GoSXCompatibilityGlobals["__gosx_reusable_engines"];
    documentActive?: () => boolean;
    documentSignal?: () => AbortSignal;
    whenDocumentActive?: () => Promise<void>;
  };
  state?: { declarativeActions?: boolean; declarativeRegions?: boolean };
  islands?: { dispose: GoSXHostDispose; disposeCompute: GoSXHostDispose };
  engines?: { dispose: GoSXHostDispose; frame(id: string): unknown };
  controllers?: { mountAll?: (manifest: unknown) => unknown; dispose?: GoSXHostDispose; installInput?: (record: unknown) => unknown };
  events?: { setup?: (root: Element, islandID: string) => unknown; extract?: (event: Event) => unknown; dispatch?: (...args: unknown[]) => unknown };
  hydration?: unknown;
  hubs?: { disconnect?: GoSXHostDispose; preparePage?: (nextDoc?: Document) => unknown; connect?: (...args: unknown[]) => unknown; connectAll?: (manifest: unknown) => unknown; revalidate?: () => unknown; reconnectDelayMs?: (attempt: number) => number };
  navigation?: GoSXHostNavigation;
  navigationScriptCache?: GoSXCompatibilityGlobals["__gosx_loaded_scripts"];
  navigationPageCache?: GoSXCompatibilityGlobals["__gosx_page_cache"];
  navigationCompanions?: { register<K extends keyof GoSXHostNavigationCompanionAPIs>(name: K, install: (context: GoSXHostNavigationCompanionAPIs[K]) => unknown): void };
  actions?: GoSXHostActions;
  stream?: GoSXHostStream;
  relay?: { send: GoSXCompatibilityGlobals["__gosx_relay_send"]; isPreview(): boolean; configure: GoSXCompatibilityGlobals["__gosx_relay_configure"]; registerPeer: GoSXCompatibilityGlobals["__gosx_relay_register_peer"]; flushInbound(): void };
  stripe?: { version: string; stripePromise: Promise<unknown> | null; stripeInstances: Map<string, unknown>; records: Map<Element, unknown> };
  gsxr?: GoSXGSXR;
  disclosure?: unknown;
  reorder?: unknown;
  transfer?: unknown;
  countdown?: unknown;
  cues?: { mute(): void; unmute(): void; toggle(): void; muted(): boolean };
  live?: { refresh(root: Element): Promise<boolean> };
  workbench?: unknown;
}

interface GoSXHostRuntimeReference {
  path: string;
  hash: string;
  manifestHash: string;
  featureMask: number;
  variant: string;
}
interface GoSXHostHandshake {
  abiVersion: number;
  mailboxVersion: number;
  manifestHash: string;
  featureMask: number;
  variant: string;
}
interface GoSXRuntimeFacade {
  support?: {
    abiVersion: number;
    mailboxVersion: number;
    manifestHash: string;
    featureMaskForVariant(variant: string): number;
    selectVariant(required: number, published?: Record<string, { size?: number }>): string;
    referenceError(ref: GoSXHostRuntimeReference): string;
    validationError(handshake: GoSXHostHandshake | null | undefined, expected?: GoSXHostRuntimeReference | number): string;
    validateHandshake(handshake: GoSXHostHandshake | null | undefined, expected?: GoSXHostRuntimeReference | number): boolean;
    requiredFeatureMask(required: number): number;
  };
  loader?: {
    load(ref: GoSXHostRuntimeReference, manifest?: unknown): Promise<void>;
    loadAOTIsland(ref: string, imports?: WebAssembly.Imports, hash?: string): Promise<WebAssembly.WebAssemblyInstantiatedSource>;
    isAOTOnlyManifest(manifest: unknown): boolean;
    handshake(): GoSXHostHandshake | null;
    supports(requiredMask?: number): boolean;
  };
  mailbox?: {
    magic: number; version: number; headerBytes: number; statusOK: number; opcodePatches: number;
    decode(input: ArrayBuffer | ArrayBufferView): unknown;
    decodePatchMailbox(input: ArrayBuffer | ArrayBufferView): { header: unknown; islandID: string; patches: unknown[] };
  };
  abi?: { handshake(): GoSXHostHandshake };
  modules?: { import(specifier: string): Promise<unknown> };
}

interface GoSXHostRelayConfig { prefix: string; allowedOrigin: string }
interface GoSXHostRelayState {
  configs: GoSXHostRelayConfig[];
  peers: { target: Window; origin: string | null }[];
  configured: boolean;
  listening: boolean;
  preview?: boolean;
  inboundBuffer?: { name: string; valueJSON: string; origin: string }[];
  isPreview?: () => boolean;
  configure?: GoSXCompatibilityGlobals["__gosx_relay_configure"];
  registerPeer?: GoSXCompatibilityGlobals["__gosx_relay_register_peer"];
  send?: GoSXCompatibilityGlobals["__gosx_relay_send"];
  flushInboundBuffer?: () => void;
}

interface GoSXBrowserFacade {
  host: GoSXHostFacade;
  runtime: GoSXRuntimeFacade;
  ready?: boolean;
  request?: GoSXHostRequest;
  reportIssue?: (issue: GoSXHostIssue) => unknown;
  reportFailure?: (operation: string, error: unknown, fields?: GoSXHostIssue) => unknown;
  clearIssues?: (predicate: (issue: GoSXHostIssue) => boolean) => void;
  clearIssueState?: (element: Element) => void;
  actions?: GoSXHostActions;
  dom?: GoSXHostDOM;
  regions?: GoSXHostRegions;
  runtimeSurfaceAPI?: GoSXHostSurfaces;
  runtimeSurfaces?: Map<Element, unknown>;
  stream?: GoSXHostStream;
  navigation?: GoSXHostNavigation;
  relay?: GoSXHostRelayState;
  cues?: GoSXHostFacade["cues"];
  live?: GoSXHostFacade["live"];
  disclosure?: unknown;
  reorder?: unknown;
  transfer?: unknown;
  countdown?: unknown;
  commands?: unknown;
  workbench?: unknown;
  identity?: GoSXHostIdentity;
  deferredEngines?: { clear(): void };
  motion?: GoSXHostMotion;
  textLayout?: { mountAll: GoSXHostMount; disposeAll: GoSXHostMount };
  transport?: {
    request?: GoSXHostRequest;
    csrfToken?: () => string;
    json?: (response: Response) => Promise<unknown>;
    scope?: (signal?: AbortSignal | null) => GoSXHostTransportScope;
    requestLatest?: GoSXHostTransportScope["requestLatest"];
    cancelRequest?: GoSXHostTransportScope["cancelRequest"];
    requestJSON?: GoSXHostTransportScope["requestJSON"];
  };
  scheduler?: {
    scope?: (signal?: AbortSignal | null) => GoSXHostSchedulerScope;
    schedule?: GoSXHostSchedulerScope["schedule"];
    cancel?: GoSXHostSchedulerScope["cancel"];
    cancelSchedule?: GoSXHostSchedulerScope["cancelSchedule"];
    frame?: GoSXHostSchedulerScope["frame"];
    cancelFrame?: GoSXHostSchedulerScope["cancelFrame"];
    cancelAll?: GoSXHostSchedulerScope["cancelAll"];
  };
  islands?: Map<string, GoSXHostIslandRecord>;
  computeIslands?: Map<string, GoSXHostIslandRecord>;
  engines?: Map<string, GoSXHostEngineRecord>;
  controllers?: Map<string, unknown>;
  hubs?: Map<string, unknown>;
  hubConnections?: Map<string, unknown>;
  sharedSignals?: {
    values: Map<string, unknown>;
    subscribers: Map<string, Map<string | number, (value: unknown, name: string) => void>>;
    nextID: number;
  };
  document?: unknown;
  diagnostics?: unknown;
  telemetry?: { emit(level: string, scope: string, message: string, fields?: Record<string, unknown>): void };
  scene3d?: unknown;
  editConflict?: unknown;
  editQueue?: unknown;
  prose?: unknown;
  arcadeAudio?: unknown;
  audioMixer?: unknown;
  netplay?: unknown;
  opengame?: unknown;
  gsxr?: GoSXGSXR;
}

interface Window extends Partial<GoSXCompatibilityGlobals> {
  __gosx: GoSXBrowserFacade;
  __gosx_action?: (id: string, handler: string, eventJSON: string) => string;
  __gosx_dispose?: GoSXHostDispose;
  __gosx_hydrate?: (id: string, component: string, propsJSON: string, program: string | Uint8Array, format: string) => string;
  __gosx_hydrate_compute?: Window["__gosx_hydrate"];
  __gosx_emit?: (level: string, scope: string, message: string, fields?: Record<string, unknown>) => void;
  __gosx_get_shared_signal?: (name: string) => string;
  /** Applies one GSXR v2 binary frame (a hub WebSocket payload) to the shared signal store. Returns "" or null on success. */
  __gosx_apply_gsxr_frame?: (frame: Uint8Array | ArrayBuffer) => string | null;
  __gosx_set_shared_signal?: (name: string, valueJSON: string) => string;
  __gosx_notify_shared_signal?: (name: string, valueJSON: string) => void;
  __gosx_subscribe_shared_signal?: (name: string, callback: (value: unknown) => void, options?: { immediate?: boolean }) => () => void;
  __gosx_set_input_batch?: { (batchJSON: string): string; exports?: WebAssembly.Exports };
  __gosx_runtime_ready?: () => void;
  __gosx_runtime_contract?: {
    abiVersion: number; mailboxVersion: number; manifestHash: string;
    mailboxMagic: number; mailboxHeaderBytes: number; mailboxFlagResponse: number;
    mailboxStatusOK: number; mailboxMaxPayload: number;
    variants: Record<string, number>;
    compatibilityVariants?: Record<string, number>;
    opcodes: { patches: number };
  };
  __gosx_manifest?: { value?: unknown; islands?: unknown[] };
  __gosx_runtime_ready_timeout_ms?: number;
  __gosx_go_wasm_factory_timeout_ms?: number;
  __gosx_engine_worker_url?: string;
  __gosx_engine_worker_wasm_exec_url?: string;
  __gosx_engine_worker_disable?: boolean;
  __gosx_engine_native_disable?: boolean;
  __gosx_engine_worker_net_transfer?: boolean;
  __gosx_relay_dispatch_inbound?: (name: string, valueJSON: string, origin: string) => void;
  __gosx_scene3d_apply_command_scripts?: GoSXHostMount;
  __gosx_scene3d_command_ring?: unknown;
  __gosx_scene3d_vessel_cutaway?: unknown;
  __gosx_scene3d_vessel_pose?: unknown;
  __gosx_bootstrap_features?: Record<string, (api: unknown) => unknown>;
  __gosx_register_bootstrap_feature?: (name: string, install: (api: unknown) => unknown) => void;
  webkitAudioContext?: typeof AudioContext;
  __feralIdentity?: GoSXHostIdentity;
  // Optional providers read by stripe-bridge.ts and engine-worker.ts.
  Stripe?: (publishableKey: string) => unknown;
  gosxDesktop?: { call(method: string, payload: unknown): unknown; on(event: string, listener: (payload: unknown) => void): () => void };
  // The Navigation API is absent from TypeScript 5.9's DOM library.
  navigation?: {
    addEventListener(type: string, listener: (event: Event & { destination?: { sameDocument?: boolean }; signal?: AbortSignal }) => void): void;
  };
}

interface Navigator {
  connection?: { saveData?: boolean };
  userAgentData?: { platform?: string };
}

// client/js/bootstrap-src/00-textlayout.ts:14-17 supplies these bindings in
// the enclosing bootstrap IIFE; they are absent when host fragments check alone.
declare const gosxHost: GoSXHostFacade;
declare const gosxHostCompatibility: GoSXHostCompatibility;
declare const gosxRuntime: GoSXRuntimeFacade;

// Shared bootstrap helpers read by the host fragments. The owners remain in
// bootstrap-src; these declarations describe the enclosing bundle scope only.
// 00-textlayout.ts:196-217, 293-348, 937.
declare function gosxReadSharedSignal(name: string, fallback?: unknown): unknown;
declare function gosxSubscribeSharedSignal(name: string, listener: (value: unknown, name: string) => void, options?: { immediate?: boolean }): () => void;
declare function setSharedSignalJSON(name: string, valueJSON: string): string | null;
declare function setSharedSignalValue(name: string, value: unknown): string | null;
declare function disposeManagedTextLayouts(root?: GoSXHostRoot): void;
// 05-document-env.ts:754; 10-runtime-scene-utils.ts:11, 166, 229, 288-346,
// 460, 507, 813-836; 30h-tail-capability-probe.ts:18.
declare function disposeManagedMotion(root?: GoSXHostRoot): void;
interface GoSXHostManifest {
  engines?: { id: string; component?: string; mountId?: string; props?: unknown }[];
  islands?: unknown[];
  computeIslands?: unknown[];
}
declare let pendingManifest: GoSXHostManifest | null;
declare function loadManifestAsync(targetDoc?: Document | null): Promise<GoSXHostManifest | null>;
declare function inflateManifestShaderLibs(manifest: GoSXHostManifest, options?: { publish?: boolean }): void;
declare function runtimeSceneNavigationTryReuse(record: GoSXHostEngineRecord, previousProps: unknown, nextProps: unknown): Promise<boolean>;
declare function fetchProgram(ref: string, format?: string): Promise<Uint8Array | string | null>;
declare function inferProgramFormat(entry: unknown): string;
declare function loadScriptTag(src: string, role?: string, registered?: () => boolean, integrity?: string): Promise<void>;
declare function capabilityList(entry: unknown): string[];
declare function runtimeCapabilityStatus(entry: unknown): { ok: boolean; requested: string[]; required: string[]; supported: string[]; missing: string[] };
declare function prepareRuntimeCapabilityProbe(entry: unknown): Promise<void>;
declare function activateInputProviders(entry: unknown): void;
declare function releaseInputProviders(record: unknown): void;
// 30b-tail-engine-mounting.ts:35-40, 428-445, 1591.
declare const pendingEngineRuntimes: Map<string, { runtime?: { frame?(): unknown } }>;
declare let goWASMEnginePageGeneration: number;
declare let lastMountManifest: GoSXHostManifest | null;
declare function disposePendingEngine(pending: unknown, restoreFallback?: boolean): void;
declare function restoreGoWASMEngineFallback(mount: Element, snapshot: Node[] | null): void;
// 30c1-tail-hub-fight-input.ts:61 and Go's wasm_exec.js.
declare function createHubInputController(record: unknown): { dispose(): void; flush(): void; onMessage(message: unknown): void } | null;
declare class Go {
  importObject: WebAssembly.Imports;
  run(instance: WebAssembly.Instance): Promise<void>;
}

/** The part of the GSXR binary codec (host/gsxr.ts) that other host files call. */
interface GoSXGSXR {
  version: number;
  TARGET_DOM: number;
  applyBytes(bytes: Uint8Array, options?: { skipTargets?: number }): number;
}
