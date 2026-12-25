# Scene3D large-asset streaming

Use a meshlet hierarchy for meshes with more triangles than you want to draw, send or keep in graphics memory at once. For Gaussian splats, you can also fetch visible pages as the camera moves. A separate WebGPU texture cache lets a custom shader request image tiles on demand.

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

Set `mesh.Positions` to three floats per vertex and `mesh.Indices` to three indices per triangle. `BuildDAG` computes smooth normals when you omit them. Zeros for normals light each triangle by the way it faces, so that a mesh with flat faces needs no vertices of its own for each. Only `WriteHierarchy` can hold that. Each meshlet holds up to 64 vertices and 124 triangles.

`mesh.Materials` holds the number of a material for each triangle. `mesh.MaterialID` is the number for a mesh with one. `meshlet.Join` makes one mesh of several, such as the parts of a model that have a material each. Join them before `BuildDAG`: then the parts stay together at every level of detail, without cracks.

Serve the file from your origin, enable the visibility buffer on the scene and name the materials.

```go
props.VisBuffer = &scene.VisBufferConfig{
    Enabled: true,
    DAGURL: "/meshes/hall.gsd",
    Materials: &scene.VisBufferMaterials{
        scene.StandardMaterial{Texture: "/textures/stone.png", NormalMap: "/textures/stone-normal.png"},
        scene.StandardMaterial{Color: "#806040", Roughness: 0.7},
    },
}
```

The first material shows on the triangles with number 0, the second on those with 1, and so on. If the mesh has a number that the list lacks, it isn't drawn, and the browser's console says which. It is drawn as soon as the list has it. A change to the list shows at once in a scene that is open. Without `Materials`, the numbers count the materials that the scene's objects use, in the order in which the browser finds them.

The file starts with the coarsest detail. The mesh appears as soon as that has arrived, whole but coarse, and sharpens while more of it loads. The GPU walks the hierarchy every frame and draws each part of the mesh with the detail it needs there. `LODErrorPixels` is how far the drawn surface, and a texture on it, may be from the original, one pixel by default. A shadow may be off by twice as many pixels of its shadow map. `Placements` draws a copy of the mesh for each entry, so an empty list draws nothing. When it is not set, the mesh is drawn once in world space.

The geometry is stored in pages of up to 110 KB. The GPU reports which pages the picture and the shadow maps need, and the page loads the ones that are missing, the coarsest first. `CacheBytes` is the graphics memory for them, 256 MB by default. When it is full, the pages that have not been needed for longest make room. A picture that needs more than fits is drawn with coarser parts, without holes. The list of all pages and meshlets, about 4% of the file, always stays in memory. So does the coarsest version of the mesh, which is one page for most, and more for a mesh of thousands of separate pieces.

A file says what it needs from the browser's runtime. If a newer GoSX wrote it than the page has, and the page can't show it right, the mesh isn't drawn, and the browser's console says so. Build the site and its files with the same version.

With many copies of a detailed mesh, the lists that the GPU works through take up to 63 MB more, and 11 MB on top with shadows. For the picture, and again for each shadow map, they hold two million pieces of up to 124 triangles to look at and half a million to draw. When they are nearly full, the next frame allows a larger error, by the same factor everywhere in the picture or in that shadow map, and so gets a little coarser. After a sudden change, such as a cut to another camera, parts of the mesh can be missing for a few frames until everything fits.

If there is more than 5 MB of geometry, the browser reads only the start of the file and then asks for single pages with HTTP range requests. The server must allow that: it sends `Accept-Ranges: bytes`, answers `206 Partial Content`, and does not compress the file. GoSX does this for files in `public`, and so do `http.ServeContent` and `http.FileServer`. From another server, the browser reads the whole file, which must then be smaller than 256 MB. A page that fails to load is asked for again after half a second, and then after twice as long each time, up to about four minutes. Its part of the mesh stays coarse until then. With an `ETag` or `Last-Modified` header, pages of two versions of the file are never mixed: a scene that is open keeps the detail it has when the file changes. Give a new version a new name to avoid that.

`meshlet.WriteDAG` writes the older GSD1 asset, which draws each copy with one level of detail and is limited to smaller scenes, because the GPU looks at every meshlet of every copy. There a `LODErrorPixels` of zero draws the finest level.

The mesh shows the texture maps of its materials: color, normal, roughness, metalness, occlusion, the packed map of the last three, and glow. That needs `mesh.UVs`, two floats per vertex. `mesh.Tangents`, four floats per vertex, are optional: without them a normal map follows the UVs of each triangle. Leave the UVs out if no material has maps. A mesh with UVs may keep more triangles, so that a texture doesn't slide over it as the detail changes. So may one whose materials change every few triangles, because a point where three or more of them meet stays where it is. With thousands of such points, the coarsest version is still big. Paint such a pattern with a texture instead.

Up to 63 materials of a mesh can have maps, or 59 in a picture of 8,192 by 4,320 pixels on a device that allows no more than 128 MB in one buffer. The ones after that show their color. All of them are drawn opaque and from the front only. Shaders, CSS variables, height maps and the maps of effects such as clearcoat and sheen have no effect on the mesh, and a `meshlet.WriteDAG` asset shows no maps at all.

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
