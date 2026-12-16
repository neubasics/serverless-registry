# Push chunked images to serverless-registry

Pushes Docker images to serverless-registry when layers exceed the Worker request body limit. Each layer is
uploaded in chunks sized by the registry's `oci-chunk-max-length` header.

Only `Basic` auth is supported. A JWT from `scripts/token-generator.ts` works as the password.

## Usage

```bash
bun install
```

Single-platform image from the local Docker daemon:

```bash
echo $PASSWORD | USERNAME_REGISTRY=<user> bun run index.ts registry.example.com/my-repo:1.2.3
```

Multi-platform image (`--oci`). Build to an OCI tarball instead of pushing from BuildKit, which sends each layer
in one request and fails with `413 Payload Too Large` behind Cloudflare:

```bash
docker buildx build --platform linux/amd64,linux/arm64 --output type=oci,dest=image-oci.tar .

echo $PASSWORD | USERNAME_REGISTRY=<user> bun run index.ts --oci image-oci.tar \
  registry.example.com/my-repo:1.2.3 registry.example.com/my-repo:latest
```

`--oci` takes a tarball or an extracted layout directory, then one or more refs. All refs must share the same
host and repository and differ only by tag.

## Environment variables

| Variable             | Default | Description                                                     |
| -------------------- | ------- | --------------------------------------------------------------- |
| `USERNAME_REGISTRY`  | -       | Basic auth username. The password is read from stdin.           |
| `SKIP_AUTH`          | unset   | Continue without credentials.                                   |
| `INSECURE_HTTP_PUSH` | `false` | `true` pushes over plain HTTP, for local registries.            |
| `MAX_RETRIES`        | `3`     | Attempts per blob and manifest. The push fails after the last.  |
| `PUSH_CONCURRENCY`   | `5`     | Parallel blob uploads. `--oci` only, the default mode uses 5.   |

## How it works

**Default mode** runs `docker save`, extracts it to `.output-image`, gzips each layer into `.cache` (`-ptr` files
hold the digest of the compressed layer), then pushes the layers, the config and a single manifest. It pushes the
first platform only.

**`--oci` mode** pushes the layout exactly as BuildKit wrote it, so digests don't change and nothing is
recompressed. It pushes every blob (largest first, skipping ones the registry has), then the per-platform and
attestation manifests, then the index under each tag. Re-running a push is safe. Nothing is written outside a
temporary directory, which is removed afterwards.

**zstd:** not needed. Chunking handles big layers regardless of compression. To use it anyway, build with
`--output type=oci,dest=image-oci.tar,compression=zstd,force-compression=true`. Clients need zstd support to pull.

## Alternatives

1. Run against the Docker overlay storage. This needs a privileged container using
   [nsenter1](https://github.com/justincormack/nsenter1) to reach the Docker storage.
2. A localhost proxy that speaks the V2 protocol and chunks. Docker has issues pushing to localhost registries.
3. Use podman, see this [GitHub comment](https://github.com/cloudflare/serverless-registry/issues/42#issuecomment-2366997382).

## Improvements

1. zstd in the default mode.
2. A better unit test suite.
