package main

import (
	"context"
	"encoding/json"
	"errors"
	"html/template"
	"net/http"
	"os"
	"sync"

	"m31labs.dev/gosx/physics"
	"m31labs.dev/gosx/room/transport"
	"m31labs.dev/gosx/scene"
)

const shellHTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Scene 3D showcase</title>
</head>
<body>
  <main>
    <h1>Scene 3D showcase</h1>
    <canvas id="scene" aria-label="3D scene"></canvas>
    <p>Scene manifest: <a href="/manifest.json">JSON</a></p>
  </main>
</body>
</html>
`

var shellTemplate = template.Must(template.New("shell").Parse(shellHTML))

// NewHandler serves a server-rendered HTML shell and its scene manifest.
func NewHandler() http.Handler {
	manifest := showcaseManifest()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}

		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			if r.Method == http.MethodHead {
				return
			}
			if err := shellTemplate.Execute(w, nil); err != nil {
				http.Error(w, "render scene shell", http.StatusInternalServerError)
			}
		case "/manifest.json":
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			if r.Method == http.MethodHead {
				return
			}
			if err := json.NewEncoder(w).Encode(manifest); err != nil {
				http.Error(w, "encode scene manifest", http.StatusInternalServerError)
			}
		default:
			http.NotFound(w, r)
		}
	})
}

func showcaseManifest() scene.IR {
	return scene.LowerScene3D(scene.Scene3DProps{
		Camera: scene.IRCamera{Kind: "perspective", Z: 5, FOV: 50, Near: 0.1, Far: 100},
		Environment: scene.IREnvironment{
			AmbientColor:     "#ffffff",
			AmbientIntensity: 0.7,
			SkyColor:         "#dceeff",
			SkyIntensity:     0.3,
		},
		Nodes: []scene.IRNode{
			scene.LowerMesh(scene.MeshElementProps{
				ID: "primary", Kind: "box", Width: 1, Height: 1, Depth: 1,
				Transform: scene.IRTransform{Y: 0.5},
			}),
			scene.LowerMesh(scene.MeshElementProps{
				ID: "secondary", Kind: "sphere", Radius: 0.5,
				Transform: scene.IRTransform{X: 1.25},
			}),
		},
	})
}

// PhysicsReplay steps a deterministic world, restores a checkpoint, and
// returns the state reached on the original and replayed timelines.
func PhysicsReplay() (expected, replayed []byte) {
	world := physics.NewWorld(physics.WorldConfig{
		Gravity: physics.Vec3{}, FixedTimestep: 1.0 / 60.0, SolverIterations: 4,
	})
	world.AddBody(physics.BodyConfig{
		ID: "body", Mass: 1, Position: physics.Vec3{X: 1},
		Velocity: physics.Vec3{X: 0.25, Y: 0.5},
	})
	for range 8 {
		world.StepFixed()
	}
	checkpoint := world.Snapshot()

	for range 20 {
		world.StepFixed()
	}
	expected = world.State()

	world.Restore(checkpoint)
	for range 20 {
		world.StepFixed()
	}
	replayed = world.State()
	return expected, replayed
}

// LoopbackSnapshot sends a snapshot through an in-memory room transport link
// and returns the received payload.
func LoopbackSnapshot(ctx context.Context, payload []byte) ([]byte, error) {
	if len(payload) == 0 {
		return nil, errors.New("snapshot must not be empty")
	}
	if ctx == nil {
		return nil, errors.New("context must not be nil")
	}

	closed := make(chan struct{})
	datagrams := make(chan []byte, 1)
	var closeOnce sync.Once
	adapter := transport.Adapter{
		OpenStream: func(context.Context) (transport.Stream, error) {
			return nil, errors.New("loopback reliable stream is not configured")
		},
		AcceptStream: func(context.Context) (transport.Stream, error) {
			return nil, errors.New("loopback reliable stream is not configured")
		},
		SendDatagram: func(ctx context.Context, data []byte) error {
			packet := append([]byte(nil), data...)
			select {
			case datagrams <- packet:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
		RecvDatagram: func(ctx context.Context) ([]byte, error) {
			select {
			case packet := <-datagrams:
				return packet, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		},
		Close: func() error {
			closeOnce.Do(func() { close(closed) })
			return nil
		},
		Closed: closed,
	}
	link, err := transport.NewRoomLink(adapter)
	if err != nil {
		return nil, err
	}
	defer link.Close()

	if err := link.SendSnapshot(ctx, payload); err != nil {
		return nil, err
	}
	return link.RecvSnapshot(ctx)
}

// main serves the scene showcase over HTTP.
func main() {
	addr := os.Getenv("ADDR")
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	if err := http.ListenAndServe(addr, NewHandler()); err != nil {
		panic(err)
	}
}
