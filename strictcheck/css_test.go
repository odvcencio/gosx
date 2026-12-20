package strictcheck

import "testing"

func TestCSSHidingReasonRespectsImportantPrecedence(t *testing.T) {
	cases := []struct {
		name string
		body string
		want bool
	}{
		{"plain_override_visible", "display: none; display: block", false},
		{"plain_override_hidden", "display: block; display: none", true},
		{"important_hidden_beats_plain_visible", "display: none !important; display: block", true},
		{"important_visible_beats_plain_hidden", "display: block !important; display: none", false},
		{"later_important_wins", "display: none !important; display: block !important", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			decls := parseCSSDeclarations(tc.body)
			if _, hidden := hidingReason(decls); hidden != tc.want {
				t.Fatalf("%q: hidden=%v want=%v (decls=%+v)", tc.body, hidden, tc.want, decls)
			}
		})
	}
}
