// Browser entry point for geometry culling and sparse material pages.
import "./virtual-texture.ts";
import "./gpu-scene-wgpu.ts";
import { ClusterHierarchy, hierarchyData, hierarchyLayout } from "./cluster-hierarchy-wgpu.mts";
import "./visbuffer-wgpu.ts";

Object.assign((window as any).__gosx_scene3d_gpu_scene_wgpu_api, { ClusterHierarchy, hierarchyData, hierarchyLayout });
