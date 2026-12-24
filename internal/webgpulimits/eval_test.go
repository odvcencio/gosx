package webgpulimits

import (
	"math/rand"
	"strings"
	"testing"
)

func TestTextReadsLikeTheJoinedString(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	texts, want := []text{{}, textOf(""), textOf("binding"), textOf("@compute")}, []string{"", "", "binding", "@compute"}
	for range 5000 {
		var joined text
		var plain string
		for range rng.Intn(5) {
			if rng.Intn(3) == 0 {
				joined.addString("\n")
				plain += "\n"
				continue
			}
			i := rng.Intn(len(texts))
			joined.add(texts[i])
			plain += want[i]
		}
		// evalDecl cuts a long value the same way.
		limit := rng.Intn(300)
		joined.n = min(joined.n, limit)
		plain = plain[:min(len(plain), limit)]
		if joined.n != len(plain) || joined.String() != plain {
			t.Fatalf("got %d bytes %q, want %q", joined.n, joined.String(), plain)
		}
		if strings.Contains(plain, "@") && !joined.at {
			t.Fatalf("%q has an unmarked @", plain)
		}
		texts, want = append(texts, joined), append(want, plain)
	}
}
