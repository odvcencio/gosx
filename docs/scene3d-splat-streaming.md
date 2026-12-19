# Stream Gaussian splats

```go
package assets

import (
	"encoding/json"
	"io"

	"m31labs.dev/gosx/assetpipe/splatstream"
	"m31labs.dev/gosx/scene"
)

func writeCloud(binary, manifest io.Writer, points []splatstream.Point) (scene.SplatIR, error) {
	index, err := splatstream.Write(binary, points, 8192)
	if err != nil {
		return scene.SplatIR{}, err
	}
	if err := json.NewEncoder(manifest).Encode(index); err != nil {
		return scene.SplatIR{}, err
	}
	return scene.SplatIR{
		ID: "cloud",
		Src: "/assets/cloud.splatbin",
		Stream: &scene.SplatStreamConfig{
			Manifest: "/assets/cloud.manifest.json",
		},
	}, nil
}
```

Use this when the point set can be stored as fixed 48-byte records and requested a page at a time. `Write` emits the binary records to its writer and returns the JSON-serializable page manifest. Keep both outputs together and publish the returned manifest at the URL in `Stream.Manifest`. Every record contains float32 position and positive linear radii, a quantized XYZW rotation, RGBA bytes, a segment ID, and quantized spherical harmonics. Supply finite positions, positive scales, a nonzero quaternion, and finite SH values.

The XYZW quaternion is normalized by the writer during encoding. The nine-value SH array is three first-order coefficients for each RGB channel in channel-major order. RGBA bytes represent opacity and tint channels in the inclusive range [0,1] after conversion to bytes. Segment IDs let the scene apply edits consistently across pages.

The example uses 8192 points per page. A page size must be positive and no larger than 65536. The writer spatially orders points and organizes pages into a refinement hierarchy. Pages carry byte offsets, counts, bounds, children, and SH scale. Records are contiguous, with 48 bytes per point. Pages are progressively useful, but final depth sorting remains global across loaded pages.

A streamed record needs at least 112 upload bytes per point on WebGPU and 64 on GL before slot overhead. Account for additional slot overhead in residency planning. `SplatStreamConfig.Budget` bounds resident bytes, per-frame upload bytes, concurrent loads, and requests. Zero values resolve to defaults, and limits are clamped to hard caps. Pick a resident budget that leaves room for the renderer and avoid treating the record size as the whole GPU allocation.

`MinPixelRadius` optionally controls the minimum projected radius for loading decisions. Omit it or choose a finite non-negative value. Keep the asset's `Src` pointed at the binary and `Manifest` at the matching JSON. For simple deployment, serve both on the same origin.

Range requests must return the requested byte range with status 206 and a correct `Content-Range` header. Responses must use identity encoding because offsets address the raw binary. For cross-origin requests, expose the `Content-Range` header with CORS `Access-Control-Expose-Headers` so the client can read it.

Segments are edited in the scene configuration by matching each `SegmentID` and specifying an edit. `Visible` can hide or show the matching points, `Opacity` sets their opacity, and `Tint` scales linear RGB. Opacity and tint values must be in [0,1]. Segment edits are global to matching IDs, including points in pages that have not yet loaded.

Streaming and enabled deformable splats are incompatible. Do not set an enabled `Deformable` config on a streamed splat. Streaming is appropriate for static page-based assets, while deformable assets require a different setup.
