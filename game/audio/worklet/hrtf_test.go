package worklet

import (
	"math"
	"runtime"
	"sync"
	"testing"
)

func TestDirectionFromVec3AndITD(t *testing.T) {
	az, el := DirectionFromVec3(0, 0, -5)
	if math.Abs(az) > 1e-9 || math.Abs(el) > 1e-9 {
		t.Fatalf("front vector gave az=%v el=%v", az, el)
	}
	if itd := ComputeITDSeconds(az, el); itd != 0 {
		t.Fatalf("expected 0 ITD ahead, got %v", itd)
	}

	azR, elR := DirectionFromVec3(2, 0, 0)
	if math.Abs(azR-math.Pi/2) > 1e-9 || math.Abs(elR) > 1e-9 {
		t.Fatalf("right vector gave az=%v el=%v", azR, elR)
	}
	itdR := ComputeITDSeconds(azR, elR)
	// Woodworth at 90 deg: (0.0875 / 343) * (pi/2 + 1) ~= 0.0006557 s.
	if itdR < 0.00060 || itdR > 0.00072 {
		t.Fatalf("unexpected 90-deg ITD: %v s", itdR)
	}

	azL, elL := DirectionFromVec3(-2, 0, 0)
	itdL := ComputeITDSeconds(azL, elL)
	if math.Abs(itdL+itdR) > 1e-12 {
		t.Fatalf("left/right ITD asymmetry: L=%v R=%v", itdL, itdR)
	}

	// Overhead source has 0 lateral ITD and ~pi/2 elevation.
	azUp, elUp := DirectionFromVec3(0, 4, 0)
	if math.Abs(elUp-math.Pi/2) > 1e-9 {
		t.Fatalf("overhead vector gave el=%v", elUp)
	}
	if itdUp := ComputeITDSeconds(azUp, elUp); math.Abs(itdUp) > 1e-9 {
		t.Fatalf("expected ~0 ITD overhead, got %v", itdUp)
	}

	ipd := ComputeIPDRadians(500, azR, 0)
	wantIPD := 2 * math.Pi * 500 * itdR
	if math.Abs(ipd-wantIPD) > 1e-9 {
		t.Fatalf("unexpected IPD: got %v want %v", ipd, wantIPD)
	}
}

func rmsQuantum(buf *[QuantumFrames]float32) float64 {
	var sum float64
	for i := 0; i < QuantumFrames; i++ {
		v := float64(buf[i])
		sum += v * v
	}
	return math.Sqrt(sum / float64(QuantumFrames))
}

func TestHRTFPannerLateralizationAndOcclusion(t *testing.T) {
	// 1. Front source should produce identical L/R outputs.
	pFront := NewHRTFPanner(DefaultSampleRate)
	pFront.SetDirection(HRTFDirection{AzimuthRad: 0, ElevationRad: 0, Gain: 1.0})

	var in, outL, outR [QuantumFrames]float32
	for i := 0; i < QuantumFrames; i++ {
		in[i] = float32(0.5 * math.Sin(2*math.Pi*2000*float64(i)/DefaultSampleRate))
	}
	pFront.ProcessQuantum(&in, &outL, &outR)
	for i := 0; i < QuantumFrames; i++ {
		if math.Abs(float64(outL[i]-outR[i])) > 1e-6 {
			t.Fatalf("front source sample %d mismatch: L=%v R=%v", i, outL[i], outR[i])
		}
	}

	// 2. Right source should have higher right-ear energy at 3 kHz (head shadow)
	// and right ear should lead left ear in time on an impulse.
	pRight := NewHRTFPanner(DefaultSampleRate)
	pRight.SetDirection(HRTFDirection{AzimuthRad: math.Pi / 2, ElevationRad: 0, Gain: 1.0})
	for i := 0; i < QuantumFrames; i++ {
		in[i] = float32(0.5 * math.Sin(2*math.Pi*3000*float64(i)/DefaultSampleRate))
	}
	// Run 2 quanta so filter settles, check 2nd quantum RMS.
	pRight.ProcessQuantum(&in, &outL, &outR)
	pRight.ProcessQuantum(&in, &outL, &outR)
	rmsL, rmsR := rmsQuantum(&outL), rmsQuantum(&outR)
	if rmsR <= rmsL*1.3 {
		t.Fatalf("expected right ear louder than left for +90deg source: rmsL=%v rmsR=%v", rmsL, rmsR)
	}

	// Impulse ITD arrival check: right ear peaks immediately, left ear delayed ~31 samples.
	pImp := NewHRTFPanner(DefaultSampleRate)
	pImp.SetDirection(HRTFDirection{AzimuthRad: math.Pi / 2, ElevationRad: 0, Gain: 1.0})
	var imp, impL, impR [QuantumFrames]float32
	imp[0] = 1.0
	pImp.ProcessQuantum(&imp, &impL, &impR)
	peakIdx := func(buf *[QuantumFrames]float32) int {
		best := 0
		bestVal := math.Abs(float64(buf[0]))
		for i := 1; i < QuantumFrames; i++ {
			if v := math.Abs(float64(buf[i])); v > bestVal {
				bestVal = v
				best = i
			}
		}
		return best
	}
	idxR, idxL := peakIdx(&impR), peakIdx(&impL)
	if idxL-idxR < 25 || idxL-idxR > 38 {
		t.Fatalf("expected ~31-sample ITD lag at 48 kHz, got idxR=%d idxL=%d", idxR, idxL)
	}

	// 3. Front vs Back spectral differentiation at 3.4 kHz.
	var probe [QuantumFrames]float32
	for i := 0; i < QuantumFrames; i++ {
		probe[i] = float32(0.5 * math.Sin(2*math.Pi*3400*float64(i)/DefaultSampleRate))
	}
	pF := NewHRTFPanner(DefaultSampleRate)
	pF.SetDirection(HRTFDirection{AzimuthRad: 0, ElevationRad: 0, Gain: 1.0})
	pB := NewHRTFPanner(DefaultSampleRate)
	pB.SetDirection(HRTFDirection{AzimuthRad: math.Pi, ElevationRad: 0, Gain: 1.0})
	var fL, fR, bL, bR [QuantumFrames]float32
	for q := 0; q < 3; q++ {
		pF.ProcessQuantum(&probe, &fL, &fR)
		pB.ProcessQuantum(&probe, &bL, &bR)
	}
	if rmsQuantum(&fL) <= rmsQuantum(&bL)*1.1 {
		t.Fatalf("expected front 3.4 kHz response > back: front=%v back=%v", rmsQuantum(&fL), rmsQuantum(&bL))
	}

	// 4. Occlusion LPF strongly attenuates 6 kHz signal.
	for i := 0; i < QuantumFrames; i++ {
		probe[i] = float32(0.5 * math.Sin(2*math.Pi*6000*float64(i)/DefaultSampleRate))
	}
	pOpen := NewHRTFPanner(DefaultSampleRate)
	pOpen.SetDirection(HRTFDirection{AzimuthRad: 0, ElevationRad: 0, Gain: 1.0, OcclusionCutoffHz: 20000})
	pOcc := NewHRTFPanner(DefaultSampleRate)
	pOcc.SetDirection(HRTFDirection{AzimuthRad: 0, ElevationRad: 0, Gain: 1.0, OcclusionCutoffHz: 400})
	for q := 0; q < 4; q++ {
		pOpen.ProcessQuantum(&probe, &fL, &fR)
		pOcc.ProcessQuantum(&probe, &bL, &bR)
	}
	if rmsQuantum(&bL) >= rmsQuantum(&fL)*0.15 {
		t.Fatalf("expected strong occlusion attenuation at 6 kHz: open=%v occluded=%v", rmsQuantum(&fL), rmsQuantum(&bL))
	}
}

func TestHRTFZeroAllocsPerQuantum(t *testing.T) {
	panner := NewHRTFPanner(DefaultSampleRate)
	var mono, outL, outR [QuantumFrames]float32
	for i := 0; i < QuantumFrames; i++ {
		mono[i] = float32(math.Sin(2 * math.Pi * 440 * float64(i) / DefaultSampleRate))
	}
	dir := HRTFDirection{AzimuthRad: 0.4, ElevationRad: 0.1, Gain: 0.85, OcclusionCutoffHz: 2500}
	panner.SetDirection(dir)
	panner.ProcessQuantum(&mono, &outL, &outR)

	allocsPanner := testing.AllocsPerRun(500, func() {
		dir.AzimuthRad += 0.001
		panner.SetDirection(dir)
		panner.ProcessQuantum(&mono, &outL, &outR)
	})
	if allocsPanner != 0 {
		t.Fatalf("HRTFPanner per-quantum allocs = %v, want 0", allocsPanner)
	}

	var mixer BinauralMixer
	mixer.Init(DefaultSampleRate)
	var inputs [MaxBinauralVoices][QuantumFrames]float32
	for v := 0; v < 8; v++ {
		mixer.Active[v] = true
		mixer.Panners[v].SetDirection(HRTFDirection{AzimuthRad: float64(v) * 0.3, Gain: 0.5})
		inputs[v] = mono
	}
	allocsMixer := testing.AllocsPerRun(200, func() {
		mixer.MixAllQuantum(&inputs, &outL, &outR)
	})
	if allocsMixer != 0 {
		t.Fatalf("BinauralMixer.MixAllQuantum allocs = %v, want 0", allocsMixer)
	}

	var ring SPSCRing
	var popped [QuantumFrames]float32
	allocsRing := testing.AllocsPerRun(500, func() {
		if !ring.PushQuantum(&mono) {
			t.Fatal("unexpected full ring")
		}
		if !ring.PopQuantum(&popped) {
			t.Fatal("unexpected empty ring")
		}
	})
	if allocsRing != 0 {
		t.Fatalf("SPSCRing PushQuantum/PopQuantum allocs = %v, want 0", allocsRing)
	}

	var sring StereoSPSCRing
	var popL, popR [QuantumFrames]float32
	allocsSRing := testing.AllocsPerRun(500, func() {
		if !sring.PushQuantum(&outL, &outR) {
			t.Fatal("unexpected full stereo ring")
		}
		if !sring.PopQuantum(&popL, &popR) {
			t.Fatal("unexpected empty stereo ring")
		}
	})
	if allocsSRing != 0 {
		t.Fatalf("StereoSPSCRing PushQuantum/PopQuantum allocs = %v, want 0", allocsSRing)
	}
}

func TestSPSCRingWrapAroundAndConcurrency(t *testing.T) {
	var ring SPSCRing
	if ring.Capacity() != DefaultSPSCCapacity {
		t.Fatalf("unexpected capacity: %d", ring.Capacity())
	}
	var q, out [QuantumFrames]float32
	// Fill completely (32 quanta).
	quantaCap := DefaultSPSCCapacity / QuantumFrames
	for n := 0; n < quantaCap; n++ {
		for i := 0; i < QuantumFrames; i++ {
			q[i] = float32(n*QuantumFrames + i)
		}
		if !ring.PushQuantum(&q) {
			t.Fatalf("push failed at %d", n)
		}
	}
	if ring.AvailableWrite() != 0 || ring.AvailableRead() != DefaultSPSCCapacity {
		t.Fatalf("unexpected full counts: write=%d read=%d", ring.AvailableWrite(), ring.AvailableRead())
	}
	if ring.PushQuantum(&q) {
		t.Fatal("expected PushQuantum on full ring to fail")
	}

	// Drain half and push more to wrap around.
	for n := 0; n < quantaCap/2; n++ {
		if !ring.PopQuantum(&out) {
			t.Fatalf("pop failed at %d", n)
		}
		if out[0] != float32(n*QuantumFrames) {
			t.Fatalf("unexpected value at %d: %v", n, out[0])
		}
	}
	for n := 0; n < quantaCap/2; n++ {
		for i := 0; i < QuantumFrames; i++ {
			q[i] = float32(100000 + n*QuantumFrames + i)
		}
		if !ring.PushQuantum(&q) {
			t.Fatalf("wrap push failed at %d", n)
		}
	}
	for n := 0; n < quantaCap; n++ {
		if !ring.PopQuantum(&out) {
			t.Fatalf("drain pop failed at %d", n)
		}
	}
	if ring.PopQuantum(&out) {
		t.Fatal("expected PopQuantum on empty ring to fail")
	}

	// Concurrent SPSC -race verification over 512 quanta.
	var sring StereoSPSCRing
	const totalQuanta = 512
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		var l, r [QuantumFrames]float32
		for qIdx := 0; qIdx < totalQuanta; qIdx++ {
			for i := 0; i < QuantumFrames; i++ {
				val := float32(qIdx*QuantumFrames + i)
				l[i] = val
				r[i] = -val
			}
			for !sring.PushQuantum(&l, &r) {
				// Yield so cooperative single-threaded GOOS=js GOARCH=wasm drains a slot.
				runtime.Gosched()
			}
		}
	}()
	go func() {
		defer wg.Done()
		var l, r [QuantumFrames]float32
		for qIdx := 0; qIdx < totalQuanta; qIdx++ {
			for !sring.PopQuantum(&l, &r) {
				// Yield so cooperative single-threaded GOOS=js GOARCH=wasm writes a slot.
				runtime.Gosched()
			}
			for i := 0; i < QuantumFrames; i++ {
				want := float32(qIdx*QuantumFrames + i)
				if l[i] != want || r[i] != -want {
					t.Errorf("sample mismatch at q=%d i=%d: got (%v,%v) want (%v,%v)", qIdx, i, l[i], r[i], want, -want)
					return
				}
			}
		}
	}()
	wg.Wait()
}
