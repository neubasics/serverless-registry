import { $, CryptoHasher, file, write } from "bun";
import { extract } from "tar";
import plimit from "p-limit";

import stream from "node:stream";
import zlib from "node:zlib";
import path from "node:path";
import { mkdir, rename, rm } from "node:fs/promises";

import { pushOci } from "./push-oci";
import { basicAuth, createRegistryClient, resolveProto, withRetries } from "./registry";

const username = process.env["USERNAME_REGISTRY"];
async function read(stream: stream.Readable): Promise<string> {
  const chunks = [];
  for await (const chunk of stream.iterator()) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

let password;
if (process.stdin.isTTY) {
  console.error(
    "You need to pass the password with a pipe operator \n\n\t'echo <YOURPASSWORD> | USERNAME_REGISTRY=... bun run index.ts'\n",
  );
} else {
  password = (await read(process.stdin)).trim();
}

if (!username || !password) {
  console.error("Username or password not defined, push won't be able to authenticate with registry");
  if (!process.env["SKIP_AUTH"]) {
    process.exit(1);
  }
}

const proto = resolveProto();
const cred = basicAuth(username, password);

if (process.argv[2] === "--oci") {
  const [layout, ...refs] = process.argv.slice(3);
  if (layout === undefined || refs.length === 0) {
    console.error("Usage: bun run index.ts --oci <oci-layout-dir|oci.tar> <image-ref> [<image-ref>...]");
    process.exit(1);
  }

  try {
    await pushOci(layout, refs, cred, proto);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
  process.exit(0);
}

const image = process.argv[2];
if (image === undefined) {
  console.error("Usage: bun run index.ts <image>\n       bun run index.ts --oci <oci-layout-dir|oci.tar> <image-ref>...");
  process.exit(1);
}

console.log("Preparing image...");
const imageMetadataRes = await $`docker images --format "{{ .ID }}" ${image}`.quiet();
if (imageMetadataRes.exitCode !== 0) {
  console.error(
    "Image",
    image,
    "doesn't exist. The docker daemon might not be running, or the image doesn't exist. Check your existing images with\n\n\tdocker images",
  );
  process.exit(1);
}

const imageID = imageMetadataRes.text();
if (imageID === "") {
  console.error("Image", image, "doesn't exist. Check your existing images with\n\n\tdocker images");
  process.exit(1);
}

console.log(`Image ${image} found locally, saving to disk...`);

const tarFile = imageID.trim() + ".tar";
const imagePath = ".output-image";
if (!(await file(tarFile).exists())) {
  const output = await $`docker save ${image} --output ${tarFile}`;

  if (output.exitCode != 0) {
    console.error("Error saving image", image, output.text());
    process.exit(1);
  }

  console.log(`Image saved as ${tarFile}, extracting...`);

  await mkdir(imagePath);

  await extract({
    file: tarFile,
    cwd: imagePath,
  });

  console.log(`Extracted to ${imagePath}`);
}

type DockerSaveConfigManifest = {
  Config: string;
  Layers: string[];
}[];

const manifests = (await Bun.file(path.join(imagePath, "manifest.json")).json()) as DockerSaveConfigManifest;

if (manifests.length == 0) {
  console.error("unexpected manifest of length 0");
  process.exit(1);
}

if (manifests.length > 1) {
  console.warn("Manifest resolved to multiple images, picking the first one");
}

const pool = plimit(5);

const cacheFolder = ".cache";

await mkdir(cacheFolder, { recursive: true });

const [manifest] = manifests;
const tasks = [];

console.log("Compressing...");
for (const layer of manifest.Layers) {
  tasks.push(
    pool(async () => {
      const layerPath = path.join(imagePath, layer);
      // docker likes to put stuff in two ways:
      //   1. blobs/sha256/<layer>
      //   2. <layer>/layer.tar
      //
      // This handles both cases.
      const layerName = layer.endsWith(".tar") ? path.dirname(layer) : path.basename(layer);

      const layerCachePath = path.join(cacheFolder, layerName + "-ptr");
      {
        const layerCacheGzip = file(layerCachePath);
        if (await layerCacheGzip.exists()) {
          const compressedDigest = await layerCacheGzip.text();
          return compressedDigest;
        }
      }

      const inprogressPath = path.join(cacheFolder, layerName + "-in-progress");
      await rm(inprogressPath, { recursive: true, force: true });

      const hasher = new Bun.CryptoHasher("sha256");
      const cacheWriter = file(inprogressPath).writer();
      const gzipStream = zlib.createGzip({ level: 9 });
      const writeStream = new stream.Writable({
        write(val: Buffer, _, cb) {
          hasher.update(val, "binary");
          cacheWriter.write(val);
          cb();
        },
      });

      gzipStream.pipe(writeStream);
      await file(layerPath)
        .stream()
        .pipeTo(
          new WritableStream({
            write(value: Uint8Array) {
              return new Promise<void>((res) => {
                const needsWriteBackoff = gzipStream.write(value);
                // We need to back-off with the writes
                if (!needsWriteBackoff) {
                  const onDrain = () => {
                    gzipStream.off("drain", onDrain);
                    res();
                  };

                  gzipStream.on("drain", onDrain);
                  return;
                }

                res();
              });
            },
            async close() {
              await new Promise((resFlush) => gzipStream.flush(() => resFlush(true)));
              await new Promise<void>((res) => gzipStream.end(res));
            },
          }),
        );

      await new Promise((res) => gzipStream.on("end", () => res(true)));

      const digest = hasher.digest("hex");
      await rename(inprogressPath, path.join(cacheFolder, digest));
      await write(layerCachePath, digest);
      return digest;
    }),
  );
}

const configManifest = path.join(imagePath, manifest.Config);
const config = await file(configManifest).text();
const configDigest = new CryptoHasher("sha256").update(config).digest("hex");

const compressedDigests = await Promise.all(tasks);

const pushTasks = [];
const url = new URL(proto + "://" + image);
const imageHost = url.host;
const imageRepositoryPathParts = url.pathname.split(":");
const imageRepositoryPath = imageRepositoryPathParts.slice(0, imageRepositoryPathParts.length - 1).join(":");
const tag =
  imageRepositoryPathParts.length > 1 ? imageRepositoryPathParts[imageRepositoryPathParts.length - 1] : "latest";

console.log("Starting push to remote");
const { pushBlob: pushLayer, pushManifest } = createRegistryClient({
  proto,
  host: imageHost,
  repository: imageRepositoryPath.replace(/^\//, ""),
  cred,
});

const layersManifest = [] as {
  readonly mediaType: "application/vnd.oci.image.layer.v1.tar+gzip";
  readonly size: number;
  readonly digest: `sha256:${string}`;
}[];

for (const compressedDigest of compressedDigests) {
  const digest = `sha256:${compressedDigest}` as const;
  const layerPath = path.join(cacheFolder, compressedDigest);
  const layerSize = file(layerPath).size;
  layersManifest.push({
    mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
    size: layerSize,
    digest,
  } as const);
  pushTasks.push(pool(() => withRetries(digest, () => pushLayer(digest, file(layerPath).stream(), layerSize))));
}

// Sizes and the stream must use bytes, not characters (config can contain non-ASCII).
const configBytes = Buffer.from(config);
pushTasks.push(
  pool(() =>
    withRetries(`sha256:${configDigest}`, () =>
      pushLayer(
        `sha256:${configDigest}`,
        new ReadableStream({
          pull(controller) {
            controller.enqueue(configBytes);
            controller.close();
          },
        }),
        configBytes.length,
      ),
    ),
  ),
);

const promises = await Promise.allSettled(pushTasks);
for (const promise of promises) {
  if (promise.status === "rejected") {
    throw promise.reason;
  }
}

const manifestObject = {
  schemaVersion: 2,
  mediaType: "application/vnd.oci.image.manifest.v1+json",
  config: {
    mediaType: "application/vnd.oci.image.config.v1+json",
    size: configBytes.length,
    digest: `sha256:${configDigest}`,
  },
  layers: layersManifest,
} as const;

await pushManifest(tag, manifestObject.mediaType, JSON.stringify(manifestObject));
console.log(manifestObject);
console.log("OK");
