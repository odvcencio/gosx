package wire

import "testing"

func TestNavigationResourcesListsOnlyWhatTheSecondPageAdds(t *testing.T) {
	from := Route{Resources: []Resource{
		{URL: "/gosx/host.js", Kind: KindScript},
		{URL: "/gosx/navigation-managed.abc.js", Kind: KindLazyScript},
		{URL: "/gosx/navigation-cues.abc.js", Kind: KindLazyScript},
	}}
	to := Route{Document: Resource{URL: "/counter/"}, Resources: []Resource{
		{URL: "/gosx/host.js", Kind: KindScript},
		{URL: "/gosx/islands.abc.js", Kind: KindScript},
	}}
	var got []string
	for _, resource := range NavigationResources(from, to) {
		got = append(got, resource.URL)
	}
	want := []string{"/gosx/navigation-managed.abc.js", "/counter/", "/gosx/islands.abc.js"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
}
