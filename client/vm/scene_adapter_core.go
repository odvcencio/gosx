//go:build js && wasm && (gosx_runtime_core || gosx_tiny_islands_only || gosx_runtime_collab)

package vm

import (
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/signal"
)

// SceneAdapter preserves the engine adapter API in the DOM-only runtime.
type SceneAdapter struct{}

// NewSceneAdapter returns nil because the core WASM runtime omits Scene3D.
func NewSceneAdapter(*engine.Program, string) *SceneAdapter { return nil }

func (*SceneAdapter) SetSharedSignal(string, *signal.Signal[Value]) {}

func (*SceneAdapter) EvalExpr(program.ExprID) Value { return Value{} }

func (*SceneAdapter) Reconcile() []engine.Command { return nil }

func (*SceneAdapter) Dispose() {}

func (*SceneAdapter) RenderBundle(int, int, float64) engine.RenderBundle {
	return engine.RenderBundle{}
}
