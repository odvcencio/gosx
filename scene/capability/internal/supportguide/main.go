// Command supportguide builds the public browser renderer reference.
package main

import (
	"bytes"
	"flag"
	"fmt"
	"os"

	"m31labs.dev/gosx/scene/capability"
)

func main() {
	out := flag.String("out", "", "Markdown destination")
	flag.Parse()
	if *out == "" {
		flag.Usage()
		os.Exit(2)
	}
	var b bytes.Buffer
	b.WriteString("# Scene3D renderer reference\n\n")
	b.WriteString("Choose a browser renderer by the features your scene uses. The [v1 support contract](scene3d-v1-support.md) explains which combinations have hardware evidence.\n\n")
	b.WriteString("<!-- Generated from scene/capability with go generate ./scene/capability. -->\n\n")
	if err := capability.WriteSupportTable(&b); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if err := os.WriteFile(*out, b.Bytes(), 0644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
