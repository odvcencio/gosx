//gosx:deterministic

package animgraph

import "m31labs.dev/gosx/det"

// FootLockConfig controls contact detection and the release/stride limits for a
// FootLocker. MaxStride bounds the correction applied toward the stance anchor;
// zero disables that bound.
type FootLockConfig struct {
	ContactThreshold float64
	ReleaseDuration  float64
	MaxStride        float64
}

// DefaultFootLockConfig returns conservative defaults for a planted foot.
func DefaultFootLockConfig() FootLockConfig {
	return FootLockConfig{
		ContactThreshold: 0.5,
		ReleaseDuration:  0.12,
		MaxStride:        0.35,
	}
}

// FootLocker pins a foot while contact is present and blends smoothly back to
// its animated position when contact ends.
type FootLocker struct {
	config        FootLockConfig
	anchor        [3]float64
	releaseFrom   [3]float64
	lastOutput    [3]float64
	releaseTime   float64
	locked        bool
	releasing     bool
	hasLastOutput bool
}

// NewFootLocker creates a locker with the defaults, or with config when one is
// supplied. Invalid negative or non-finite configuration values use defaults.
func NewFootLocker(config ...FootLockConfig) *FootLocker {
	cfg := DefaultFootLockConfig()
	if len(config) > 0 {
		cfg = config[0]
		defaults := DefaultFootLockConfig()
		if det.IsNaN(cfg.ContactThreshold) || det.IsInf(cfg.ContactThreshold, 0) || cfg.ContactThreshold <= 0 || cfg.ContactThreshold > 1 {
			cfg.ContactThreshold = defaults.ContactThreshold
		}
		if det.IsNaN(cfg.ReleaseDuration) || det.IsInf(cfg.ReleaseDuration, 0) || cfg.ReleaseDuration < 0 {
			cfg.ReleaseDuration = defaults.ReleaseDuration
		}
		if det.IsNaN(cfg.MaxStride) || det.IsInf(cfg.MaxStride, 0) || cfg.MaxStride < 0 {
			cfg.MaxStride = defaults.MaxStride
		}
	}
	return &FootLocker{config: cfg}
}

// Reset clears the current stance anchor and release state.
func (fl *FootLocker) Reset() {
	if fl == nil {
		return
	}
	fl.anchor = [3]float64{}
	fl.releaseFrom = [3]float64{}
	fl.lastOutput = [3]float64{}
	fl.releaseTime = 0
	fl.locked = false
	fl.releasing = false
	fl.hasLastOutput = false
}

// Locked reports whether the foot is currently in contact and anchored.
func (fl *FootLocker) Locked() bool {
	return fl != nil && fl.locked
}

// Anchor returns the active stance anchor. It is zero when no stance is active.
func (fl *FootLocker) Anchor() [3]float64 {
	if fl == nil {
		return [3]float64{}
	}
	return fl.anchor
}

// Update applies contact-aware locking to an animated world-space foot
// position. Contact is expected in [0,1]. A rising contact captures the
// current position; a falling contact smoothsteps from the constrained stance
// position to the animated position over ReleaseDuration. dt <= 0 pauses that
// blend. The returned correction toward the anchor never exceeds MaxStride.
func (fl *FootLocker) Update(position [3]float64, contact, dt float64) [3]float64 {
	if fl == nil || !finiteFootLock(position[0]) || !finiteFootLock(position[1]) || !finiteFootLock(position[2]) || !finiteFootLock(contact) {
		return position
	}
	if contact < 0 {
		contact = 0
	} else if contact > 1 {
		contact = 1
	}

	if contact >= fl.config.ContactThreshold {
		if !fl.locked {
			if fl.releasing && fl.hasLastOutput {
				fl.anchor = fl.lastOutput
			} else {
				fl.anchor = position
			}
			fl.releaseTime = 0
			fl.releasing = false
			fl.locked = true
		}
		out := fl.constrainToAnchor(position)
		fl.remember(out)
		return out
	}

	if fl.locked {
		fl.locked = false
		fl.releasing = true
		fl.releaseTime = 0
		fl.releaseFrom = fl.constrainToAnchor(position)
	}
	if !fl.releasing {
		fl.remember(position)
		return position
	}
	if fl.config.ReleaseDuration <= 0 {
		fl.clearRelease()
		fl.remember(position)
		return position
	}
	if finiteFootLock(dt) && dt > 0 {
		fl.releaseTime += dt
		if fl.releaseTime > fl.config.ReleaseDuration {
			fl.releaseTime = fl.config.ReleaseDuration
		}
	}
	u := fl.releaseTime / fl.config.ReleaseDuration
	// Smoothstep has zero slope at both ends of the swing release.
	smooth := float64(float64(u*u) * float64(3-float64(2*u)))
	var out [3]float64
	for i := range out {
		out[i] = fl.releaseFrom[i] + float64(float64(position[i]-fl.releaseFrom[i])*smooth)
	}
	if fl.releaseTime >= fl.config.ReleaseDuration {
		fl.clearRelease()
		out = position
	}
	fl.remember(out)
	return out
}

func (fl *FootLocker) constrainToAnchor(position [3]float64) [3]float64 {
	dx := fl.anchor[0] - position[0]
	dy := fl.anchor[1] - position[1]
	dz := fl.anchor[2] - position[2]
	distance := det.Sqrt(float64(float64(dx*dx) + float64(float64(dy*dy)+float64(dz*dz))))
	if fl.config.MaxStride > 0 && distance > fl.config.MaxStride {
		scale := fl.config.MaxStride / distance
		return [3]float64{
			position[0] + float64(dx*scale),
			position[1] + float64(dy*scale),
			position[2] + float64(dz*scale),
		}
	}
	return fl.anchor
}

func (fl *FootLocker) remember(position [3]float64) {
	fl.lastOutput = position
	fl.hasLastOutput = true
}

func (fl *FootLocker) clearRelease() {
	fl.anchor = [3]float64{}
	fl.releaseFrom = [3]float64{}
	fl.releaseTime = 0
	fl.releasing = false
}

func finiteFootLock(value float64) bool {
	return !det.IsNaN(value) && !det.IsInf(value, 0)
}
