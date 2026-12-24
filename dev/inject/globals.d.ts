// Types that the scripts `gosx dev` puts in every page share. They run beside
// the inspector (server/devtools_inspector.ts), which types window.__gosx and
// the Scene3D command bus.

/** An event of the dev server. data is the JSON text of its payload. */
interface DevEvent { type: string; data: string }

interface DevEventSource {
  addEventListener(name: string, listener: (event: DevEvent) => void): void;
}

/** One build diagnostic. dev/hotswap_ws.go writes it. */
interface DevDiagnostic {
  subsystem?: string; code?: string; file?: string; line?: number; column?: number;
  severity?: string; message?: string;
}

interface DevErrorPayload {
  error?: string; message?: string; subsystem?: string; diagnostics?: DevDiagnostic[] | null;
  preserveLiveScene?: boolean; rolledBack?: boolean;
}

type DevUniforms = Record<string, unknown>;

interface DevSurfaceTexture {
  name?: string; uri?: string; colorSpace?: string; previewURI?: string; refinementURI?: string;
}

interface DevShaderLayout {
  material: string;
  surfaceTextures?: DevSurfaceTexture[];
  uniformBlock?: { defaults?: { name?: string; values?: number[] }[] };
}

/** The shader text of one Selena material, as the event and a scene record carry it. */
interface DevMaterialShaders {
  customVertex?: string; customFragment?: string;
  customVertexWGSL?: string; customFragmentWGSL?: string;
  specularFragmentGLSL?: string; specularFragmentWGSL?: string;
  shaderLayout?: DevShaderLayout | null;
}

/** An object, material, mesh, points layer, model override or post effect. */
interface DevSceneRecord extends DevMaterialShaders {
  id?: string; shaderBackend?: string; customUniforms?: DevUniforms | null;
  // A post effect names the same fields differently.
  vertexGLSL?: string; fragmentGLSL?: string; vertexWGSL?: string; fragmentWGSL?: string;
  uniforms?: DevUniforms | null;
}

interface DevParticles {
  id?: string; computeBackend?: string; computeWGSL?: string; computeEntry?: string;
  renderShaderLayout?: DevShaderLayout | null; renderUniforms?: DevUniforms | null;
  renderVertex?: string; renderFragment?: string; renderVertexWGSL?: string; renderFragmentWGSL?: string;
}

interface DevComputeGraph {
  id?: string; module?: { name?: string; sha256?: string }; params?: DevUniforms | null;
}

type DevWaterKernel = "simulationWGSL" | "normalWGSL" | "causticsWGSL" | "seedWGSL" | "dropWGSL" | "displacementWGSL" | "objectShadowWGSL";

interface DevWaterSystem extends Partial<Record<DevWaterKernel, string>> {
  id?: string; computeBackend?: string; computeSource?: string; computeSourceFiles?: Record<string, string> | null;
}

/** The live scene that a mounted Scene3D keeps on its element. */
interface DevSceneState {
  objects?: Map<string, DevSceneRecord>;
  _materialSource?: DevSceneRecord[]; materials?: DevSceneRecord[];
  instancedMeshes?: DevSceneRecord[]; instancedGLBMeshes?: DevSceneRecord[];
  points?: DevSceneRecord[]; postEffects?: DevSceneRecord[]; postFXMaxPixels?: number;
  models?: { materialOverride?: DevSceneRecord | null }[];
  computeParticles?: DevParticles[]; computeGraphs?: DevComputeGraph[]; waterSystems?: DevWaterSystem[];
  _modelHydrationPromise?: Promise<unknown> | null;
}

interface DevSceneMount extends HTMLElement { __gosxScene3DState?: DevSceneState }

/** window.__gosx.scene3d, for the mounts that these scripts read. */
interface DevSceneAPI { dispatchCommands(mount: DevSceneMount, commands: InspectorCommand[]): Promise<unknown> }

interface Window {
  __gosxDevReload?: boolean;
  __gosxDevSelena?: boolean;
  __gosxDevElio?: boolean;
  __gosxDevEvents?: DevEventSource;
  __gosxDevSSE?: EventSource;
  __gosxDevWS?: WebSocket;
  __gosxDevShowError?: (input: DevErrorPayload | string | null) => void;
  __gosxDevClearError?: () => void;
  __gosx_reload_program?: (islandID: string, program: string, format: string) => unknown;
  __gosx_apply_patches?: (islandID: string, patch: string) => unknown;
}
