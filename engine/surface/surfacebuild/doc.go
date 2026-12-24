// Package surfacebuild compiles the engine surfaces of a GoSX project.
//
// Discover finds the .gsx components marked `//gosx:engine surface`, lowers
// each to shared-VM bytecode, and registers it for package surface, whose
// NewRenderer draws the component and whose Handler serves the bytecode:
//
//	if err := surfacebuild.Discover("."); err != nil {
//		log.Fatal(err)
//	}
//	app.Mount("/gosx/engines/", surface.Handler())
//	app.Mount("/gosx/surface/", surface.RuntimeHandler())
//
// The package is separate from surface because it links the .gsx compiler,
// which programs that only draw surfaces don't need. A js/wasm build of it is
// empty: the browser only runs bytecode that the host has compiled.
package surfacebuild
