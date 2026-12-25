// Browser entry point for geometry culling and sparse material pages.
import "./virtual-texture.ts";
import "./gpu-scene-wgpu.ts";
import { ClusterHierarchy } from "./cluster-hierarchy-wgpu.mts";
import { HierarchyReader, rangeReader } from "./cluster-pages-wgpu.mts";
import { MapShading, mapSnippets, materialMaps } from "./cluster-material-wgpu.mts";
import { ClusterPages } from "./cluster-residency-wgpu.mts";
import { ClusterShadows, copyBounds } from "./cluster-shadows-wgpu.mts";
import { ShadowPages } from "./cluster-shadow-pages-wgpu.mts";
import "./visbuffer-wgpu.ts";

Object.assign((window as any).__gosx_scene3d_gpu_scene_wgpu_api, { ClusterHierarchy, ClusterPages, HierarchyReader, rangeReader, ClusterShadows, ShadowPages, copyBounds,
  MapShading, mapSnippets, materialMaps });
