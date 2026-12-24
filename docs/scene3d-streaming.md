# Scene3D large-asset streaming

Use a meshlet hierarchy when the GPU can hold the full geometry and you want its detail to vary with distance. For Gaussian splats, you can fetch visible pages as the camera moves. A separate WebGPU texture cache lets a custom shader request image tiles on demand.

## Meshlet DAGs

Build a hierarchy from a triangle mesh and write it as an asset.

```go
func writeMesh(w io.Writer, mesh meshlet.Mesh) error {
    dag, err := meshlet.BuildDAG(mesh, meshlet.DAGOptions{})
    if err != nil {
        return err
    }
    return meshlet.WriteHierarchy(w, dag)
}
```

Set `mesh.Positions` to three floats per vertex and `mesh.Indices` to three indices per triangle. `BuildDAG` computes smooth normals when you omit them. Each meshlet holds up to 64 vertices and 124 triangles. Set `mesh.MaterialID` to the material's index in the Scene3D palette.

Serve the file from your origin and enable the visibility buffer on the scene.

```go
props.VisBuffer = &scene.VisBufferConfig{
    Enabled: true,
    DAGURL: "/meshes/hall.gsd",
}
```

The file starts with the coarsest detail. The mesh appears as soon as that has arrived, whole but coarse, and sharpens while the rest loads. The full hierarchy stays on the GPU, up to 256 MB. The GPU walks it every frame and draws each part of the mesh with the detail it needs there. `LODErrorPixels` is how far the drawn surface may be from the original, one pixel by default. `Placements` draws a copy of the mesh for each entry, so an empty list draws nothing. When it is not set, the mesh is drawn once in world space.

`meshlet.WriteDAG` writes the older GSD1 asset, which draws each copy with one level of detail and is limited to smaller scenes, because the GPU looks at every meshlet of every copy. There a `LODErrorPixels` of zero draws the finest level.

Keep ordinary geometry in the scene for devices that use forward rendering, and to have something to show until the first part of the file arrives.

## Gaussian splat range streaming

Use `assetpipe/splatstream.Write` to write fixed-size records and obtain a JSON page manifest. Publish both files and connect the manifest to `SplatIR.Stream.Manifest`:

```go
index, err := splatstream.Write(binaryWriter, points, 8192)
if err != nil { return err }
if err := json.NewEncoder(manifestWriter).Encode(index); err != nil { return err }
cloud := scene.SplatIR{
    ID: "cloud", Src: "/assets/cloud.splatbin",
    Stream: &scene.SplatStreamConfig{Manifest: "/assets/cloud.manifest.json"},
}
```

Choose a page size between 1 and 65,536 records. Each record occupies 48 bytes. Supply finite coordinates, positive radii and a nonzero quaternion. The writer normalizes the quaternion, groups points by location and records the byte offsets, bounds and child pages in the manifest.

Each point carries RGBA bytes, a segment ID and nine finite spherical harmonic coefficients. Supply three first-order coefficients each for red, green and blue.

Configure the server to return `206 Partial Content` and the correct `Content-Range` for every requested byte range. Serve the binary without content encoding so offsets match the manifest. For cross-origin requests, expose `Content-Range` through `Access-Control-Expose-Headers`.

Use `SplatStreamConfig.Budget` to cap resident bytes, uploaded bytes per frame, concurrent loads and requests per frame. Zero fields select defaults. Allow at least 112 upload bytes per WebGPU point or 64 per WebGL point, plus slot overhead. Set `MinPixelRadius` to a finite, non-negative threshold to skip small pages. Segment edits apply to points with the same ID even if they arrive later. Use streaming for static splats and leave deformation disabled. See [Stream Gaussian splats](scene3d-splat-streaming.md) for a full example.

## Opt-in virtual texture sampling and feedback

Load the `visbuffer` chunk (`bootstrap-feature-scene3d-visbuffer.js`) before calling the virtual texture API. Supply an asynchronous tile loader that returns exactly `tileSize * tileSize * 4` bytes in RGBA order and honors the abort signal.

```js
const { create, wgsl } = window.__gosx_scene3d_virtual_texture_api;
const vt = create(device, {
  size: 4096, tileSize: 128, cacheBytes: 16 * 1024 * 1024,
  load: async (mip, x, y, signal) => fetchTile(mip, x, y, signal),
});
```

Set `size` to `tileSize` times a power of two. Reserve enough `cacheBytes` for the R32Uint page table and at least one RGBA8 tile. The root tile stays resident so the shader can fall back to a coarser image as pages arrive. `maxInFlight` defaults to four concurrent requests.

1. Bind `vt.pageTable` as `texture_2d<u32>` and `vt.tiles` as `texture_2d_array<f32>` in your WebGPU pass. Include `wgsl` in your shader and call `virtualTextureSample` with your UVs and mip level.
2. Collect the pages you need with `virtualTextureFeedbackId(mip, vec2u(x, y))`. It stores the mip level in bits 24–31, y in bits 12–23 and x in bits 0–11.
3. Read the keys back, order them by priority and call `vt.feedback(new Uint32Array(keys))`. Each call replaces the desired set. Include pages you still need.
4. Call `await vt.idle()` before checking a completed upload. Inspect `vt.stats()` for capacity, resident tiles, memory, uploads, evictions and failed requests.
5. Call `vt.destroy()` when you dispose of the material, scene or device.
