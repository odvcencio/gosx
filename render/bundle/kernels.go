package bundle

import _ "embed"

// The browser and native renderers compile the same Elio-generated text.
// Regenerate with cmd/buildbootstrap; its --check mode checks both artifacts.

//go:embed instanced-cull.wgsl
var cullWGSL string

//go:embed cluster-grid.wgsl
var clusterGridWGSL string
