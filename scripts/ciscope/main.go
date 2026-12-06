// Command ciscope prints the lists that CI gates derive from the source tree.
//
//	go run ./scripts/ciscope det-packages   packages marked //gosx:deterministic
//	go run ./scripts/ciscope modules        Go modules nested below the root
//
// It prints one "./path" per line. Run it from the repository root.
package main

import (
	"fmt"
	"os"

	"m31labs.dev/gosx/internal/ciscope"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: ciscope det-packages|modules")
		os.Exit(2)
	}
	var list []string
	var err error
	switch os.Args[1] {
	case "det-packages":
		list, err = ciscope.MarkedPackages(".")
	case "modules":
		list, err = ciscope.NestedModules(".")
	default:
		fmt.Fprintf(os.Stderr, "ciscope: unknown list %q\n", os.Args[1])
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "ciscope:", err)
		os.Exit(1)
	}
	for _, p := range list {
		fmt.Println(p)
	}
}
