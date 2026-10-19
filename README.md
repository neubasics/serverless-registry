# Container Registry in Workers

This repository contains a container registry implementation in Workers that uses R2.

It supports all pushing and pulling workflows. It also supports
Username/Password and public key JWT based authentication.

### Deployment

You have to install all the dependencies with [pnpm](https://pnpm.io/installation) (other package managers may work, but only pnpm is supported.)

```bash
$ pnpm install
```

After installation, there are a few steps to actually deploy the registry into production:

1. Create your own wrangler config file based on the example files in this repo.

Cloudflare recommends [`wrangler.jsonc`](https://developers.cloudflare.com/workers/wrangler/configuration/) for new projects, but `wrangler.toml` is also supported. Pick whichever you prefer:

```bash
# JSONC (recommended)
$ cp wrangler.example.jsonc wrangler.jsonc

# or TOML
$ cp wrangler.example.toml wrangler.toml
```

2. Setup the R2 Bucket for this registry

```bash
$ npx wrangler --env production r2 bucket create r2-registry
```

Add this to your wrangler config file:

```jsonc
// wrangler.jsonc
"r2_buckets": [
  { "binding": "REGISTRY", "bucket_name": "r2-registry" }
]
```

```toml
# wrangler.toml
r2_buckets = [
  { binding = "REGISTRY", bucket_name = "r2-registry" }
]
```

3. Deploy your image registry

```bash
$ npx wrangler deploy --env production
```

Your registry should be up and running. It will refuse any requests if you don't setup credentials.

### Adding username password based authentication

Set the USERNAME and PASSWORD as secrets with `npx wrangler secret put USERNAME --env production` and `npx wrangler secret put PASSWORD --env production`.

### Adding JWT authentication with public key

You can add a base64 encoded JWT public key to verify passwords (or token) that are signed by the private key.
`npx wrangler secret put JWT_REGISTRY_TOKENS_PUBLIC_KEY --env production`

Tokens are bound to a single registry. Every token must carry an `aud` claim naming
the registry it is for, and a request is rejected with `401` unless `aud` matches the
host it arrived on. `createToken()` sets this from its `registryUrl` argument. Only
host and port are compared, so `https://registry.example`, `http://registry.example`
and `registry.example` are equivalent, but `registry.example:8787` is a different
registry from `registry.example`.

Every token must also carry a `repositories` claim listing what it may access:

- `"*"` allows every repository.
- `"acme/*"` allows everything under `acme/`, including nested names, but not `acme` itself.
- `"acme/app"` allows exactly that repository.

A missing, empty, or malformed `repositories` claim is rejected with `401`. A valid token
used on a repository outside its scope gets `403`. `GET /v2/_catalog` lists only the
repositories inside the scope, and a blob that is a mounted link into a repository outside
the scope is also refused with `403`. A cross-repository mount needs both the target and
the `from` repository in scope.

**Give each deployment its own key pair.** Deployments sharing a
`JWT_REGISTRY_TOKENS_PUBLIC_KEY` form one trust domain, and the `aud` check and the
`repositories` scope are all that separate them.

### Read-only tokens

Set a second public key to accept pull-only tokens, signed by a different private key:

`npx wrangler secret put JWT_REGISTRY_TOKENS_READ_ONLY_PUBLIC_KEY --env production`

- A token that verifies against this key is always pull-only, whatever capabilities it claims.
- It must carry `exp`, `aud`, and `repositories`.
- The main key is tried first, so the two variables must hold different keys. If they are the same, the read-only key is ignored.
- Setting either JWT key turns on JWT mode, which disables `USERNAME`/`PASSWORD` and `READONLY_USERNAME`/`READONLY_PASSWORD`. To push, also set `JWT_REGISTRY_TOKENS_PUBLIC_KEY` and use a token signed by its private key.
- Keep the read-only private key with the service that issues customer licenses. It can only mint pull tokens.

Generate a key pair and mint a token with the bundled script (Node 24 or later):

```bash
node scripts/token-generator.ts keygen

node scripts/token-generator.ts mint \
  --private-key "$PRIVATE_KEY" \
  --aud registry.example.com \
  --repo "acme/*" \
  --repo "tools/cli" \
  --account customer-42 \
  --expires-days 365
```

Customers log in with any username and the token as the password:

```bash
docker login registry.example.com -u customer -p "$TOKEN"
```

### Using with Docker

You can use this registry with Docker to push and pull images.

Example using `docker push` and `docker pull`:

```bash
export REGISTRY_URL=your-url-here

# Replace $PASSWORD and $USERNAME with the actual credentials
echo $PASSWORD | docker login --username $USERNAME --password-stdin $REGISTRY_URL
docker pull ubuntu:latest
docker tag ubuntu:latest $REGISTRY_URL/ubuntu:latest
docker push $REGISTRY_URL/ubuntu:latest

# Check that pulls work
docker rmi ubuntu:latest $REGISTRY_URL/ubuntu:latest
docker pull $REGISTRY_URL/ubuntu:latest
```

### Configuring Pull fallback

You can configure the R2 registry to fallback to another registry if
it doesn't exist in your R2 bucket. It will download from the registry
and copy it into the R2 bucket. In the next pull it will be able to pull it directly from R2.

This is very useful for migrating from one registry to `serverless-registry`.

It supports both Basic and Bearer authentications as explained in the
[registry spec](https://distribution.github.io/distribution/spec/auth/token/).

In your wrangler config file:

```jsonc
// wrangler.jsonc
"env": {
  "production": {
    "vars": {
      "REGISTRIES_JSON": "[{ \"registry\": \"https://url-to-other-registry\", \"password_env\": \"REGISTRY_TOKEN\", \"username\": \"username-to-use\" }]"
    }
  }
}
```

```toml
# wrangler.toml
[env.production.vars]
REGISTRIES_JSON = "[{ \"registry\": \"https://url-to-other-registry\", \"password_env\": \"REGISTRY_TOKEN\", \"username\": \"username-to-use\" }]"
```

Set as a secret the registry token of the registry you want to setup
pull fallback in.

For example [gcr](https://cloud.google.com/artifact-registry/docs/reference/docker-api):

```
cat ./registry-service-credentials.json | base64 | npx wrangler secret put REGISTRY_TOKEN --env production
```

[Github](https://github.com/settings/tokens) for example uses a simple token that you can copy.

```
echo $GITHUB_TOKEN | npx wrangler secret put REGISTRY_TOKEN --env production
```

The trick is always looking for how you would login in Docker for
the target registry and setup the credentials.

**Never put a registry password/token inside your wrangler config file, please always use `wrangler secrets put`**

You can also use docker.io with anonymous authentication:

```jsonc
// wrangler.jsonc
"REGISTRIES_JSON": "[{ \"registry\": \"https://index.docker.io/\" }]"
```

```toml
# wrangler.toml
REGISTRIES_JSON = "[{ \"registry\": \"https://index.docker.io/\" }]"
```

You can also set your `docker.io` credentials in the configuration to not have any rate-limiting.

### Known limitations

Right now there is some limitations with this container registry.

- Pushing with docker is limited to images that have layers of maximum size 500MB. Refer to maximum request body sizes in your Workers plan.
- To circumvent that limitation, you can either manually interact with the R2 bucket to upload the layer or take a
  peek at the `./push` folder for some inspiration on how can you push big layers.
- If you use `npx wrangler dev` and push to the R2 registry with docker, the R2 registry will have to buffer the request on the Worker.

## License

The project is licensed under the [Apache License](https://opensource.org/licenses/apache-2.0/).

### Contribution

See `CONTRIBUTING.md` for contributing to the project.
