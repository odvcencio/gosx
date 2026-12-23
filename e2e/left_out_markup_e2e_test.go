//go:build e2e

package e2e

import (
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

// checkLeftOutMarkup opens a page whose guard leaves out an island and a
// streamed section. The visitor must not receive their content, and the page's
// other island must start although its manifest follows after a slow section.
func checkLeftOutMarkup(t *testing.T, chrome, address string) {
	for _, member := range []bool{false, true} {
		name, url := "visitor", address
		if member {
			name, url = "member", address+"?member=1"
		}
		t.Run(name, func(t *testing.T) {
			resp, err := http.Get(url)
			if err != nil {
				t.Fatal(err)
			}
			body, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil || resp.StatusCode != http.StatusOK {
				t.Fatalf("status %d, %v:\n%s", resp.StatusCode, err, body)
			}
			for _, text := range []string{"MEMBER-label", "MEMBER-section"} {
				if got := strings.Contains(string(body), text); got != member {
					t.Errorf("answer holds %s: %v, want %v", text, got, member)
				}
			}
			page := newBrowserPage(t, chrome, nil, 1024, 768, "", 60*time.Second)
			page.navigate(t, url)
			sections, buttons := "PUBLIC-section", []string{"public-button"}
			if member {
				sections, buttons = "MEMBER-section,PUBLIC-section", append(buttons, "member-button")
			}
			page.waitFor(t, `Array.from(document.querySelectorAll("p.later"), p => p.textContent).join(",") === "`+sections+`"`, 10*time.Second, "streamed sections "+sections)
			for _, id := range buttons {
				page.waitFor(t, `(() => {
					const root = document.getElementById("`+id+`")?.closest("[data-gosx-island]");
					return !!root && window.__gosx?.islands?.get(root.id)?.root === root;
				})()`, 10*time.Second, id+" island started")
				var before, after int
				page.eval(t, `Number(document.getElementById("`+id+`").textContent)`, &before)
				page.eval(t, `document.getElementById("`+id+`").click()`, nil)
				page.waitFor(t, `Number(document.getElementById("`+id+`").textContent) !== `+strconv.Itoa(before), 10*time.Second, id+" click")
				page.eval(t, `Number(document.getElementById("`+id+`").textContent)`, &after)
				if after != before+1 {
					t.Errorf("%s went from %d to %d", id, before, after)
				}
			}
			var islands int
			page.eval(t, `window.__gosx.islands.size`, &islands)
			if islands != len(buttons) {
				t.Errorf("%d islands started, want %d", islands, len(buttons))
			}
			if errors := page.PageErrors(); len(errors) > 0 {
				t.Errorf("page errors: %v", errors)
			}
		})
	}
}
