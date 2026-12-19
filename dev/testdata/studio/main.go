// Command studio serves a disposable GoSX Studio project for the browser checks.
package main

import (
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"time"

	"m31labs.dev/gosx/dev"
)

func main() {
	if len(os.Args) != 2 {
		log.Fatal("expected a temporary project directory")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	s := &dev.Server{Dir: os.Args[1]}
	server := &http.Server{Handler: s.StudioHandler(), ReadHeaderTimeout: 5 * time.Second}
	fmt.Printf("http://%s\n", listener.Addr())
	log.Fatal(server.Serve(listener))
}
