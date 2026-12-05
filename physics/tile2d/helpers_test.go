package tile2d

import "testing"

// testWorld parses rows with the default legend (plus '/' and '\\' slopes) and
// returns a world over them.
func testWorld(t testing.TB, tile int, rows ...string) *World {
	t.Helper()
	g, err := ParseGrid(rows, map[rune]Cell{'/': {KindSlopeR, 1}, '\\': {KindSlopeL, 1}}, tile)
	if err != nil {
		t.Fatal(err)
	}
	return NewWorld(NewMap(g, Options{}))
}
