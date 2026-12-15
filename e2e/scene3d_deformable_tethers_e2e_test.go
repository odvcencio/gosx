//go:build e2e

package e2e

import (
	"fmt"
	"testing"
)

// TestDeformablePinnedShellReachOnTheGPU runs 128 disjoint vanes under gust reversals and checks pinned path lengths.
func TestDeformablePinnedShellReachOnTheGPU(t *testing.T) {
	dir, url, _ := resolveDeformableMLL(t)
	browser := openDeformablePage(t, deformableDirectClothProps(url), dir, nil, 2, 2)

	for _, mat := range [][2]float64{{.22, .018}, {275, .018}, {275, .0018}, {275, .00018}, {275, .000018}, {275, .0000018}, {275, .00000018}, {275, 0}} {
		t.Logf("material density=%g bend=%g", mat[0], mat[1])

		var got struct {
			Worst   float64
			Travel  float64
			Drift   float64
			Samples int
		}

		script := fmt.Sprintf(`
(async () => {
  const api = window.__gosx_scene3d_deformable_api;
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBuffersPerShaderStage: adapter.limits.maxStorageBuffersPerShaderStage,
    },
  });

  let system = null;
  let staging = null;

  try {
    const weights = await (await fetch(%q)).arrayBuffer();
    device.pushErrorScope("validation");

    const positions = [];
    const triangles = [];
    const pins = [];
    const offsets = [
      [-0.002, 0, 0],
      [0.002, 0, 0],
      [-0.0015, 0.010, 0.001],
      [0.0015, 0.010, 0.001],
      [-0.0008, 0.021, 0.003],
      [0.0008, 0.021, 0.003],
      [0, 0.030, 0.007],
    ];
    const localTriangles = [0, 2, 1, 1, 2, 3, 2, 4, 3, 3, 4, 5, 4, 6, 5];

    for (let i = 0; i < 128; i++) {
      const base = i * 7;
      const x = -24 + i * (48 / 127);
      const z = -1 - i * 0.7;

      for (let v = 0; v < offsets.length; v++) {
        positions.push(x + offsets[v][0], offsets[v][1], z + offsets[v][2]);
      }
      for (let tri = 0; tri < localTriangles.length; tri++) {
        triangles.push(base + localTriangles[tri]);
      }
      pins.push(base, base + 1, base + 2, base + 3);
    }

    const material = {
      density: %g,
      thickness: 0.0008,
      mu: 2200,
      lambda: 1400,
      bendingStiffness: %g,
    };

    const mesh = api.buildClothMeshData(
      new Float32Array(positions),
      new Uint32Array(triangles),
      new Uint32Array(pins),
      material,
    );

    system = api.createDeformableSystem(device, mesh, {
      kind: "shell",
      weights,
      material,
      solverMode: "nedo",
      collisionMode: "analytical",
      batchComputePass: true,
      fusedFastPath: true,
      iterations: 2,
      substeps: 1,
    });

    if (system.stats().modelArch !== "nedo_v4") {
      throw new Error("expected nedo_v4 model architecture, got " + system.stats().modelArch);
    }

    const frameBytes = mesh.positions.byteLength;
    staging = device.createBuffer({
      size: 128 * frameBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    for (let frame = 0; frame < 128; frame++) {
      const encoder = device.createCommandEncoder();
      const ok = system.step(encoder, {
        dt: 1 / 60,
        simTime: frame / 60,
        gravity: [0, -9.81, 0],
        wind: [frame < 64 ? 6 : -6, 0, 2],
        dragCoeff: 0.00143,
        liftCoeff: 0.000455,
        damping: 3.6,
      });
      if (!ok) {
        throw new Error("deformable system step failed at frame " + frame);
      }
      encoder.copyBufferToBuffer(
        system.buffers().positions,
        0,
        staging,
        frame * frameBytes,
        frameBytes,
      );
      device.queue.submit([encoder.finish()]);
    }

    await staging.mapAsync(GPUMapMode.READ);
    const view = staging.getMappedRange();
    const allPositions = new Float32Array(view);
    const rest = mesh.positions;

    for (let i = 0; i < allPositions.length; i++) {
      if (!Number.isFinite(allPositions[i])) {
        throw new Error("non-finite position at index " + i);
      }
    }

    const vertexDistance = (framePositions, a, b) => {
      const dx = framePositions[a * 3] - framePositions[b * 3];
      const dy = framePositions[a * 3 + 1] - framePositions[b * 3 + 1];
      const dz = framePositions[a * 3 + 2] - framePositions[b * 3 + 2];
      return Math.sqrt(dx * dx + dy * dy + dz * dz);
    };

    let worst = 0;
    let drift = 0;
    let travel = 0;

    for (let frame = 0; frame < 128; frame++) {
      const framePositions = new Float32Array(view, frame * frameBytes, rest.length);

      for (let p = 0; p < pins.length; p++) {
        const vertex = pins[p];
        const dx = framePositions[vertex * 3] - rest[vertex * 3];
        const dy = framePositions[vertex * 3 + 1] - rest[vertex * 3 + 1];
        const dz = framePositions[vertex * 3 + 2] - rest[vertex * 3 + 2];
        const displacement = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (displacement > drift) {
          drift = displacement;
        }
      }

      for (let vane = 0; vane < 128; vane++) {
        const base = vane * 7;
        for (let vertex = base + 4; vertex < base + 7; vertex++) {
          const dx = framePositions[vertex * 3] - rest[vertex * 3];
          const dy = framePositions[vertex * 3 + 1] - rest[vertex * 3 + 1];
          const dz = framePositions[vertex * 3 + 2] - rest[vertex * 3 + 2];
          const displacement = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (displacement > travel) {
            travel = displacement;
          }
        }

        const reach4 = vertexDistance(framePositions, base + 4, base + 2) / 0.0113;
        const reach5 = vertexDistance(framePositions, base + 5, base + 3) / 0.0113;
        // Vertex 6 has equal-length shortest paths via vertices 4 and 5 to pins 2 and 3; measure against the nearer pin.
        const reach6 = Math.min(vertexDistance(framePositions, base + 6, base + 2), vertexDistance(framePositions, base + 6, base + 3)) / 0.0215;
        worst = Math.max(worst, reach4, reach5, reach6);
      }
    }

    staging.unmap();

    const validationError = await device.popErrorScope();
    if (validationError) {
      throw new Error("GPU validation error: " + validationError.message);
    }

    return { Worst: worst, Drift: drift, Travel: travel, Samples: 128 };
  } finally {
    if (staging) {
      staging.destroy();
    }
    if (system) {
      system.dispose();
    }
    device.destroy();
  }
})()
`, url, mat[0], mat[1])

		browser.eval(t, script, &got)

		t.Log("deformable pinned shell reach metrics:", "worst", got.Worst, "travel", got.Travel, "drift", got.Drift, "samples", got.Samples)

		if got.Samples != 128 {
			t.Errorf("Samples = %d, want 128", got.Samples)
		}
		if got.Worst > 1.05 {
			t.Errorf("Worst = %v, want <= 1.05", got.Worst)
		}
		if got.Drift > 0.00001 {
			t.Errorf("Drift = %v, want <= 0.00001", got.Drift)
		}
		if mat[1] == .000018 {
			if got.Travel <= 0.0001 || got.Travel >= 0.020 {
				t.Errorf("Travel = %v, want > 0.0001 && < 0.020 for calibrated flexible strip", got.Travel)
			}
		} else if got.Travel <= 0.000001 {
			t.Errorf("Travel = %v, want > 0.000001", got.Travel)
		}

	}

	assertNoDeformableGPUErrors(t, browser)
}
