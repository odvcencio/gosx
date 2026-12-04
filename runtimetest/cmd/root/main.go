// Command root prints the same built runtime root used by Go tests. The Node
// size gate invokes it without having to implement a second runtime build.
package main

import (
	"fmt"
	"os"

	"m31labs.dev/gosx/internal/runtimetestroot"
)

func main() {
	root, err := runtimetestroot.Root()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(root)
}
