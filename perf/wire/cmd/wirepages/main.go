// Command wirepages counts the bytes and requests of a set of pages, and of the
// first in-page navigation from one page to another. It reports counts only:
// no timing, so the numbers do not depend on the load of the machine.
//
//	wirepages -base http://127.0.0.1:8080 -route /plain -route /counter -navigate /plain=/counter
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"m31labs.dev/gosx/perf/wire"
)

type list []string

func (l *list) String() string     { return strings.Join(*l, ",") }
func (l *list) Set(v string) error { *l = append(*l, v); return nil }

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "wirepages:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("wirepages", flag.ContinueOnError)
	base := fs.String("base", "", "base URL of a running app")
	var routes, navigations list
	fs.Var(&routes, "route", "path to measure (repeatable)")
	fs.Var(&navigations, "navigate", "FROM=TO in-page navigation to measure (repeatable)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	crawl := func(route string) (wire.Route, error) {
		return wire.Crawl(ctx, wire.Options{}, "pages", *base, route)
	}
	for _, route := range routes {
		page, err := crawl(route)
		if err != nil {
			return err
		}
		report(out, route, page.Requests, page.TotalWireBytes, append([]wire.Resource{page.Document}, page.Resources...))
	}
	for _, navigation := range navigations {
		from, to, ok := strings.Cut(navigation, "=")
		if !ok {
			return fmt.Errorf("-navigate wants FROM=TO, got %q", navigation)
		}
		first, err := crawl(from)
		if err != nil {
			return err
		}
		second, err := crawl(to)
		if err != nil {
			return err
		}
		fetched := wire.NavigationResources(first, second)
		var total int64
		for _, resource := range fetched {
			total += resource.WireBytes
		}
		report(out, from+" -> "+to, len(fetched), total, fetched)
	}
	return nil
}

// report prints one line for the page and one for each response. The script
// lines of the on-demand kind are not in the totals.
func report(out io.Writer, name string, requests int, total int64, resources []wire.Resource) {
	fmt.Fprintf(out, "PAGE %s requests=%d bytes=%d\n", name, requests, total)
	for _, r := range resources {
		fmt.Fprintf(out, "  %-8s %7d %s\n", r.Kind, r.WireBytes, r.URL)
	}
}
