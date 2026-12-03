package studiomotion

import "testing"

func TestGSXProjectAttributeWithTrailingSemicolon(t *testing.T) {
	src := []byte(`package app
import m "m31labs.dev/gosx/motion"
func render() any {
	p := m.NewProgram("intro")
	return <div value={p.Hover("hover", "#card"); /* trailing */} />
}
`)
	source, err := Parse("page.gsx", src)
	if err != nil {
		t.Fatal(err)
	}
	for _, site := range source.Sites {
		if site.ProgramID == "intro" && site.SignalID == "hover" && source.String(site.Expr) == `p.Hover("hover", "#card")` {
			return
		}
	}
	t.Fatal("the trailing semicolon hid the authored attribute expression")
}
