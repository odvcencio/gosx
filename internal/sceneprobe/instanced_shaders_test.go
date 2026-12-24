package sceneprobe

import "testing"

func TestNeedsInstancedShaders(t *testing.T) {
	for props, want := range map[string]bool{
		`{"scene":{"instancedMeshes":[{"id":"a","count":1}]}}`:                                                                 false,
		`{"scene":{"instancedMeshes":[{"id":"a","customVertex":"void f(){}"}]}}`:                                               true,
		`{"scene":{"instancedMeshes":[{"id":"a","customFragment":"void f(){}"}]}}`:                                             true,
		`{"scene":{"instancedMeshes":[{"id":"a","shaderLayout":{}}]}}`:                                                         true,
		`{"instancedMeshes":[{"id":"a"}],"materials":[{"customUniforms":{"u_x":1}}]}`:                                          true,
		`{"scene":{"instancedMeshes":[{"id":"a"}],"materials":[{"kind":"standard"}]}}`:                                         false,
		`{"scene":{"objects":[{"id":"box","customVertex":"void f(){}"}],"materials":[{"customVertex":"void f(){}"}]}}`:         false,
		`{"scene":{"instancedMeshes":[{"id":"a","materialOverride":{"customVertex":"void f(){}"}}],"objects":[{"id":"box"}]}}`: true,
	} {
		if got := Decode([]byte(props)).NeedsInstancedShaders(); got != want {
			t.Errorf("NeedsInstancedShaders(%s) = %v, want %v", props, got, want)
		}
	}
}
