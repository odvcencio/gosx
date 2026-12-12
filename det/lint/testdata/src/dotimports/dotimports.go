//gosx:deterministic

package dotimports

import (
	. "math"
	. "time"
)

func clocks(x float64) Duration {
	_ = Now()           // want `wall-clock: time.Now .*`
	_ = Sin(x)          // want `math-call: math.Sin can differ .* use det.Sin`
	return Since(Now()) // want `wall-clock: time.Since .*` `wall-clock: time.Now .*`
}
