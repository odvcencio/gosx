// Keep retained build artifacts out of the root module's ./... package pattern.
// This module is only a boundary; build outputs are not a GoSX source package.
module m31labs.dev/gosx-build-artifacts

go 1.26

toolchain go1.26.12
