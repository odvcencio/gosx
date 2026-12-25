// Browser entry point for virtual shadow maps.
import "./vsm-wgpu.ts";
import { ShadowCasters, steadyBounds } from "./vsm-casters-wgpu.mts";

Object.assign((window as any).__gosx_scene3d_vsm_wgpu_api, { ShadowCasters, steadyBounds });
