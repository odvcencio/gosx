// Command deferred-islands is the e2e fixture for islands that a streamed
// ctx.SuspenseState block registers after the page manifest has flushed.
//
//   - /after-boot has a shell island and a block that resolves after the
//     runtime has booted, so the manifest delta applies to a running runtime.
//   - /before-boot has a shell island and a block that resolves at once, so
//     the delta script runs before the runtime has booted and queues.
//   - /bare has no shell island, so nothing but the section needs the runtime,
//     and the delta has to load the island runtime itself.
//   - /links goes to the last two by a GoSX link, which copies the page in and
//     runs none of its plain inline scripts.
package main

import (
	"log"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/route"
	"m31labs.dev/gosx/server"
)

func main() {
	_, thisFile, _, _ := runtime.Caller(0)
	root := server.ResolveAppRoot(thisFile)
	file := filepath.Join(root, "app", "deferred.gsx")

	box := func(state *server.PageState, component string) (gosx.Node, error) {
		prog, err := route.LoadFileProgram(file)
		if err != nil {
			return gosx.Node{}, err
		}
		return route.RenderProgramComponentNode(prog, component, route.ProgramRenderEnv{
			RenderIsland: state.Runtime().Island,
		})
	}

	app := server.New()
	app.EnableNavigation()
	page := func(shell bool, delay time.Duration) func(ctx *server.Context) gosx.Node {
		return func(ctx *server.Context) gosx.Node {
			var head gosx.Node = gosx.Text("")
			if shell {
				n, err := box(&ctx.PageState, "ShellBox")
				if err != nil {
					return gosx.Text(err.Error())
				}
				head = n
			} else {
				ctx.Runtime().EnableBootstrap()
			}
			return gosx.El("main",
				head,
				ctx.SuspenseState(gosx.El("p", gosx.Text("loading")), func(state *server.PageState) (gosx.Node, error) {
					time.Sleep(delay)
					return box(state, "LateBox")
				}),
			)
		}
	}
	app.Page("GET /after-boot", page(true, 2500*time.Millisecond))
	app.Page("GET /before-boot", page(true, 0))
	app.Page("GET /bare", page(false, 0))
	app.Page("GET /links", func(ctx *server.Context) gosx.Node {
		return gosx.El("main",
			server.Link("/before-boot", gosx.Attrs(gosx.Attr("id", "to-before-boot")), gosx.Text("shell")),
			server.Link("/bare", gosx.Attrs(gosx.Attr("id", "to-bare")), gosx.Text("bare")),
		)
	})

	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	log.Printf("deferred-islands fixture listening on http://localhost:%s", port)
	log.Fatal(app.ListenAndServe(":" + port))
}
