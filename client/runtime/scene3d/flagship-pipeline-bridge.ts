// Module bridge installed by bootstrap-feature-scene3d-selena-effect.js.
import {
  createDefaultFlagshipConfig,
  buildFlagshipFrameGraph,
  runAliasedFlagshipFrame,
  disposeFlagshipFrameGraph,
} from "./flagship-pipeline.mts";

type FlagshipFrameGraphAPI = {
  createDefaultFlagshipConfig: typeof createDefaultFlagshipConfig;
  buildFlagshipFrameGraph: typeof buildFlagshipFrameGraph;
  runAliasedFrame: typeof runAliasedFrame;
  disposeFlagshipFrameGraph: typeof disposeFlagshipFrameGraph;
};

function runAliasedFrame(ctx: any): any {
  return runAliasedFlagshipFrame(ctx);
}

if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_frame_graph_api = {
    createDefaultFlagshipConfig,
    buildFlagshipFrameGraph,
    runAliasedFrame,
    disposeFlagshipFrameGraph,
  } satisfies FlagshipFrameGraphAPI;
}
