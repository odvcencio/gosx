package sceneprobe

import "testing"

func TestNeedsGPUDrivenHost(t *testing.T) {
	for props, want := range map[string]bool{
		`{"gpuDriven":{"occlusion":false}}`:                                          true,
		`{"scene":{"gpuDriven":{"shadowCulling":true}}}`:                             true,
		`{"environment":{"gpuDriven":{"enabled":true}}}`:                             true,
		`{"scene":{"environment":{"gpuDriven":{"enabled":true}}}}`:                   true,
		`{"scene":{"environment":{"gpuDriven":{"enabled":false}}}}`:                  false,
		`{"scene":{"instancedMeshes":[{"id":"a","count":1}]}}`:                       false,
		`{"scene":{"computeParticles":[{"id":"dust","count":8}]},"gpuDriven":false}`: false,
	} {
		if got := Decode([]byte(props)).NeedsGPUDrivenHost(); got != want {
			t.Errorf("NeedsGPUDrivenHost(%s) = %v, want %v", props, got, want)
		}
	}
}
