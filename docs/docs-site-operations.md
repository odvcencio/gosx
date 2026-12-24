# GoSX docs operations

The production site is [gosx.m31labs.dev](https://gosx.m31labs.dev). It runs
the application in `examples/gosx-docs`; it is not a separate static-docs
stack. The public image therefore exercises the same server components,
actions, islands, hubs, Scene3D runtime, metadata, and deployment bundle that
the guides describe.

## Runtime contract

- `GET /healthz` proves the process is serving requests.
- `GET /readyz` proves configured readiness checks pass.
- `GET /api/site` reports the deployed GoSX version, immutable Git revision,
  build timestamp, Go runtime, and canonical public origin.
- `GET /sitemap.xml` is generated from the documentation and demo catalogs.
- `GET /robots.txt` points crawlers at that sitemap.

Production must set `GOSX_ENV=production`, `PUBLIC_URL`, `GOSX_DOCS_REVISION`,
`GOSX_DOCS_BUILT_AT`, and the out-of-band `SESSION_SECRET`. The checked-in
Kubernetes manifest intentionally contains placeholders for the image
repository, namespace, image digest, and build identity; applying it directly
is expected to fail image resolution.

Local build prerendering and built-identity probes use fresh disposable session
secrets and loopback listeners. Prerendering keeps `PORT` numeric and supplies
the GoSX listener separately through `GOSX_LISTEN_ADDR`. It leaves `PUBLIC_URL`
unchanged, so configured origins and application defaults survive in exported
canonical and OpenGraph metadata. Local processes never inherit a deployed
session secret.
The running deployment still uses its stable secret from the cluster; disposable
keys are not included in the image or deployment manifest.

## Deploy

From a clean commit on a Linux/amd64 host and Linux/amd64 Docker daemon with
Docker, `kubectl`, `jq`, TinyGo 0.41.1, registry credentials, and the target
Kubernetes context configured:

```sh
GOSX_DOCS_REGISTRY=registry.example.com/team/gosx-docs \
GOSX_DOCS_NAMESPACE=docs \
TINYGO=/opt/tinygo-0.41.1/bin/tinygo \
GOSX_TINYGO_GOROOT=/opt/go1.25.5 \
  scripts/deploy-gosx-docs.sh
```

`GOSX_DOCS_REGISTRY` is the image repository and `GOSX_DOCS_NAMESPACE` is the
target Kubernetes namespace. Both are site-specific, so they stay out of the
repository: export them, or define them in `$HOME/.config/gosx/deploy.env`
(set `GOSX_DEPLOY_ENV` to use another file). The script refuses to run without
both values.

The script deploys `main`: it refuses any checkout except a clean one of that
branch at exactly the newest `origin/main`. To deploy a published release
instead, name its tag and run the script of an up-to-date `main` from a clean
checkout of the tag:

```sh
git checkout --detach v0.70.0
GOSX_DOCS_DEPLOY_RELEASE_TAG=v0.70.0 \
TINYGO=/opt/tinygo-0.41.1/bin/tinygo \
GOSX_TINYGO_GOROOT=/opt/go1.25.5 \
  /path/to/main/scripts/deploy-gosx-docs.sh
```

The site is built from the current directory, and the checks come from beside
the script. The source check then wants all of this: the tag has the form
`v1.2.3`, `origin` has it, it names exactly the checked-out commit, that commit
is part of `origin/main`, and GitHub shows a published release for it that is
neither a draft nor a prerelease. It checks again after the build, before the
image is built and pushed. The settings file cannot set the tag.

`GOSX_TINYGO_GOROOT` must point at the Go 1.25.5 compatibility toolchain used
by TinyGo. The deployment passes its validated TinyGo executable to the CLI
through `TINYGO`, preserving the caller's `PATH` and selected `wasm-opt`.
The CLI also accepts `TINYGO` for custom compiler paths during ordinary builds;
an unavailable explicit compiler fails in auto/tinygo mode instead of selecting
a prebuilt runtime. Explicit prebuilt mode keeps its existing behavior.
The target Deployment and `gosx-docs` Secret must already exist; the
script verifies that the Secret's `session-secret` is present without passing it
to local build or identity probes. Those use independently random keys. The deploy script refuses
a dirty tree, clears and regenerates the entire production `dist/` bundle with
an explicit public origin and build identity, checks the built image platform,
pushes a Git-tagged OCI image, resolves its registry digest, and renders that
immutable digest into the manifest. It then performs a server-side dry run and
diff, applies a zero-unavailable rolling update, and verifies all three
identities:

- the Deployment template names the exact registry digest, revision, and build
  timestamp;
- every ready pod names that exact template image and reports the exact pulled
  digest;
- the public metadata endpoint reports the exact framework version, revision,
  build timestamp, and public origin.

Any failure after the Kubernetes apply arms an automatic Deployment rollback.
The rollback atomically restores the complete captured pod template only while
the failed release is still current; it refuses to overwrite a concurrent
deployment. The script then waits for the restored template and probes
`/healthz` before it exits with the original deployment failure. It will not
apply or push from an uncommitted worktree.

The container root is read-only. An init container copies the image's staged
HTML into a bounded writable `emptyDir` mounted at `/opt/gosx-docs/static`, so
the default ISR store can refresh an artifact without making the rest of the
image writable.

The optional redirect manifest `deploy/gosx-demo.yaml` uses the same
`__NAMESPACE__` placeholder. Render it before applying:
`sed "s/__NAMESPACE__/$GOSX_DOCS_NAMESPACE/g" deploy/gosx-demo.yaml | kubectl apply -f -`.
This command and the rollback commands below read `GOSX_DOCS_NAMESPACE` from
your current shell. If you keep it only in `deploy.env`, load it first with
`set -a; . "$HOME/.config/gosx/deploy.env"; set +a`.

For an image-only rollout, build `Dockerfile.runtime` with
`GOSX_DOCS_IMAGE_REVISION` and `GOSX_DOCS_IMAGE_BUILT_AT` build arguments from
the production bundle. Its entrypoint sets those values for the server, even
when the existing Deployment still has the previous release's environment
values. Pin the pushed image by registry digest and verify `/api/site` against
the new identity. The normal deploy script still updates the Deployment
template identity as described above.

To validate an existing deployment without changing it:

```sh
scripts/smoke-gosx-docs.sh https://gosx.m31labs.dev
```

The smoke command validates health/readiness, metadata and action paths,
search, sitemap coverage, the special `/docs/` canonical redirect, ordinary
prerendered pages served through ISR, and real compiled CSS, JavaScript, WASM,
source-image, and optimized-image responses. It does not trigger a public
state-changing ISR revalidation.

To assert an exact deployment identity outside the deploy script, provide all
of the release fields:

```sh
GOSX_DOCS_EXPECT_FRAMEWORK_VERSION="v0.39.0" \
GOSX_DOCS_EXPECT_REVISION="$(git rev-parse HEAD)" \
GOSX_DOCS_EXPECT_BUILT_AT="2026-08-13T03:30:00Z" \
GOSX_DOCS_EXPECT_PUBLIC_URL="https://gosx.m31labs.dev" \
  scripts/smoke-gosx-docs.sh https://gosx.m31labs.dev
```

## Roll back

The Deployment retains five revisions. Inspect and undo with standard
Kubernetes rollout commands, then run the same public smoke gate:

```sh
kubectl rollout history -n "$GOSX_DOCS_NAMESPACE" deployment/gosx-docs
kubectl rollout undo -n "$GOSX_DOCS_NAMESPACE" deployment/gosx-docs
kubectl rollout status -n "$GOSX_DOCS_NAMESPACE" deployment/gosx-docs --timeout=5m
scripts/smoke-gosx-docs.sh https://gosx.m31labs.dev
```
