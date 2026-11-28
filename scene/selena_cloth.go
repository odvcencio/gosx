package scene

import _ "embed"

// SelenaClothSource provides gsxClothWeave(uv, threads, depth) for authored
// cloth. It returns the slope a plain weave of round threads adds to the
// shading normal, as (along u, along v) in the surface's tangent frame:
// threads.x threads per unit of u and threads.y per unit of v, alternating
// over and under, with depth the slope at a thread's flank (0.1 to 0.3 reads
// as knit jersey). The weave fades out where a thread is narrower than about
// three pixels, so it shows in close-ups and never shimmers at a distance.
// Add the result to the slopes a material already bends its normal by; it
// changes no colour. Prepend it before linking materials. Derivatives make it
// fragment-only; call it before divergent control flow.
//
//go:embed selena_cloth.sel
var SelenaClothSource string
