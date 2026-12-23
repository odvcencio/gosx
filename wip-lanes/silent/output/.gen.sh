go run -tags "grammar_subset grammar_subset_typescript" ./cmd/buildbootstrap >/dev/null || exit 1
echo @@TAR; tar cf - client/runtime/scene3d/webgpu-compose-present-shader.ts render/bundle/compose-present.wgsl render/bundle/tonemap_modes.go | gzip -1 | base64; echo @@ENDTAR
go test ./scene/... ./island ./server ./client/vm ./render/... ./internal/runtimebundle ./internal/scenechunks ./examples/gosx-docs/... ./perf/ouroboros 2>&1 | grep -v "^ok" | tail -60
go vet -tags e2e ./e2e && echo vet-ok
echo "gofmt: $(gofmt -l scene render e2e)"
echo @@DONE
