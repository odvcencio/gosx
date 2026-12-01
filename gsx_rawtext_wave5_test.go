package gosx

import "testing"

func TestRawTextDoubleLessThanBeforeClosingTag(t *testing.T) {
	cases := []struct {
		name string
		src  string
	}{
		{
			name: "double_lt_before_script_close",
			src:  "package p\n\ncomponent Page() {\n\treturn <div><script>var x = a <</script></div>\n}\n",
		},
		{
			name: "partial_close_tag_before_script_close",
			src:  "package p\n\ncomponent Page() {\n\treturn <div><script>var s = \"</foo</script></div>\n}\n",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tree, lang, err := Parse([]byte(tc.src))
			if err != nil {
				t.Fatalf("Parse failed: %v", err)
			}
			if root := tree.RootNode(); root == nil || root.HasError() {
				t.Fatalf("unexpected syntax error parsing %q", tc.name)
			} else if root.Type(lang) == "" {
				t.Fatalf("missing root type")
			}
		})
	}
}
