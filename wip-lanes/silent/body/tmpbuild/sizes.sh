(cd client/runtime && { [ -d node_modules ] || npm ci --silent; })
go run -tags "grammar_subset grammar_subset_typescript" ./cmd/buildbootstrap -emit tmpbuild/out >/dev/null && (cd tmpbuild/out && wc -c bootstrap*.js)
