"use strict";

// The stream owner closes over renderer state. Its upload helpers live outside
// the renderer, so isolated VM fixtures need both parts of the implementation.
function webGLInstancedStreamSource(source: string): string {
  function section(first: string, next: string): string {
    const start = source.indexOf("function " + first + "(");
    const end = source.indexOf("function " + next + "(", start);
    if (start < 0 || end <= start) throw new Error("Missing WebGL stream section " + first + " through " + next);
    return source.slice(start, end);
  }
  const owner = section("uploadInstancedStream", "bindInstancedVertexAttribute");
  // The motion benchmark also loads revisions where the owner was self-contained.
  if (!owner.includes("sceneWebGLUploadStreamImpl(")) return owner;
  return owner + "\n" + section("sceneWebGLStreamSubData", "sceneWebGLDrawInstancedMeshGeometry");
}

const shared = module.exports = { webGLInstancedStreamSource };
export type Exports = typeof shared;
