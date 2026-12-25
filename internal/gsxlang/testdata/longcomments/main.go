// Command longcomments reads a source file with a long list of comments once,
// in the way its first argument names. Its second argument is the number of
// comments. TestLongCommentListsTakeLinearWork counts the work.
package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/odvcencio/gotreesitter"
	"github.com/odvcencio/gotreesitter/grammars"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/format"
	"m31labs.dev/gosx/highlight"
)

func main() {
	if err := read(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func read(how, count string) error {
	n, err := strconv.Atoi(count)
	if err != nil {
		return err
	}
	comments := strings.Repeat("// comment\n", n)
	goSource := "package app\n" + comments + "var x = 1\n"
	page := "package app\n" + comments + "func Page() Node {\n\treturn <p>hi</p>\n}\n"
	switch how {
	case "highlight":
		if got := strings.Count(highlight.HTML("go", goSource), "ts-comment"); got != n {
			return fmt.Errorf("highlighted %d comments, want %d", got, n)
		}
	case "compile":
		program, err := gosx.Compile([]byte(page))
		if err != nil {
			return err
		}
		if len(program.Components) != 1 {
			return fmt.Errorf("compiled %d components, want 1", len(program.Components))
		}
	case "format":
		out, err := format.Source([]byte(page))
		if err != nil {
			return err
		}
		if got := strings.Count(string(out), "// comment\n"); got != n {
			return fmt.Errorf("formatted %d comments, want %d", got, n)
		}
	case "query":
		// An app that reads source itself, with the parser that GoSX brings.
		lang := grammars.GoLanguage()
		query, err := gotreesitter.NewQuery("(comment) @comment", lang)
		if err != nil {
			return err
		}
		tree, err := gotreesitter.NewParser(lang).Parse([]byte(goSource))
		if err != nil {
			return err
		}
		defer tree.Release()
		if got := len(query.Execute(tree)); got != n {
			return fmt.Errorf("found %d comments, want %d", got, n)
		}
	default:
		return fmt.Errorf("unknown way to read %q", how)
	}
	return nil
}
