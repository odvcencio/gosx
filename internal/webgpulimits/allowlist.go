package webgpulimits

// An AllowedFinding is a known violation that the lint tolerates for now.
//
// The list can only shrink. TestRuntimeStaysWithinWebGPUCoreLimits fails when:
//
//   - the scan reports a finding that is not here (fix the code, do not add);
//   - an entry here matches no finding (the violation is fixed, so delete the
//     entry);
//   - the list is longer than allowlistCeiling.
//
// Lower allowlistCeiling to the new length whenever you delete an entry.
type AllowedFinding struct {
	// Key is Finding.Key: rule|file|unit|entry.
	Key string
	// Added is the date the entry went on the list, as YYYY-MM-DD.
	Added string
	// Reason says why the code breaks the rule and what fixes it.
	Reason string
}

// allowlistCeiling is the most entries the allowlist may hold.
const allowlistCeiling = 0

// Allowlist holds the known violations. There are none.
var Allowlist = []AllowedFinding{}
