// Command buildbootstrap compiles the client runtime bundles to check them and
// to record their digests in the bundle lock. It commits no bundle.
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"

	"m31labs.dev/gosx/internal/runtimebundle"
)

func main() {
	if err := runtimebundle.Run(os.Args[1:]); err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
