// Package scene3d_bench provides a head-to-head benchmark harness comparing
// GoSX Scene3D against a Three.js reference harness across five canonical 3D
// workloads:
//   - 1k-unique-meshes: 1,000 distinct mesh draw calls
//   - 100k-instances: 100,000 instanced / GPU-driven stress
//   - 500-skinned-rigs: 500 animated skeletal rigs / crowd figures
//   - pbr-postfx-hero: clustered lights + cascaded shadows + SSAO + bloom + TAA
//   - cold-start-first-frame: bundle parse to first complete rendered frame
//
// Metric aggregation, workload descriptors, and reference HTML generation run
// completely offline with no network access; browser execution uses
// browsertest.Start and browsertest.HardwareOrSwiftShaderGPUFlags when invoked
// explicitly by a runner.
package scene3d_bench
