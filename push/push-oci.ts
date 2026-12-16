import { file } from "bun";
import { extract } from "tar";
import plimit from "p-limit";

import path from "node:path";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";

import { createRegistryClient, withRetries } from "./registry";

type Descriptor = { mediaType: string; digest: string; size: number };

function parseRef(ref: string) {
  const slash = ref.indexOf("/");
  if (slash === -1) throw new Error(`image ref ${ref} must include the registry host`);
  const host = ref.slice(0, slash);
  const rest = ref.slice(slash + 1);
  const colon = rest.lastIndexOf(":");
  const hasTag = colon > rest.lastIndexOf("/");
  return {
    host,
    repository: hasTag ? rest.slice(0, colon) : rest,
    tag: hasTag ? rest.slice(colon + 1) : "latest",
  };
}

export async function pushOci(layoutArg: string, refs: string[], cred: string, proto: "http" | "https"): Promise<void> {
  if (!(await stat(layoutArg)).isFile()) {
    return pushOciLayout(layoutArg, refs, cred, proto);
  }

  const extractedDir = await mkdtemp(path.join(tmpdir(), "oci-layout-"));
  try {
    await extract({ file: layoutArg, cwd: extractedDir });
    console.log(`Extracted ${layoutArg} to ${extractedDir}`);
    await pushOciLayout(extractedDir, refs, cred, proto);
  } finally {
    await rm(extractedDir, { recursive: true, force: true });
  }
}

async function pushOciLayout(layoutDir: string, refs: string[], cred: string, proto: "http" | "https"): Promise<void> {
  const parsedRefs = refs.map(parseRef);
  const { host: imageHost, repository } = parsedRefs[0];
  for (const parsed of parsedRefs) {
    if (parsed.host !== imageHost || parsed.repository !== repository) {
      throw new Error("All image refs must share the same registry host and repository");
    }
  }
  const tags = [...new Set(parsedRefs.map((p) => p.tag))];
  const client = createRegistryClient({ proto, host: imageHost, repository, cred });

  function blobPath(digest: string): string {
    const [algorithm, hex] = digest.split(":");
    if (algorithm !== "sha256" || !hex) throw new Error(`unsupported digest ${digest}`);
    return path.join(layoutDir, "blobs", algorithm, hex);
  }

  const blobs = new Map<string, number>();
  const manifests = new Map<string, { mediaType: string; raw: Buffer }>();

  async function walk(descriptor: Descriptor): Promise<void> {
    if (manifests.has(descriptor.digest)) return;
    const blob = file(blobPath(descriptor.digest));
    if (!(await blob.exists())) throw new Error(`blob ${descriptor.digest} is missing from the OCI layout`);
    const raw = Buffer.from(await blob.arrayBuffer());
    const json = JSON.parse(raw.toString("utf8"));

    if (Array.isArray(json.manifests)) {
      for (const child of json.manifests as Descriptor[]) await walk(child);
    } else {
      const config = json.config as Descriptor;
      blobs.set(config.digest, config.size);
      for (const layer of json.layers as Descriptor[]) blobs.set(layer.digest, layer.size);
    }
    manifests.set(descriptor.digest, { mediaType: json.mediaType ?? descriptor.mediaType, raw });
  }

  const layoutIndex = await file(path.join(layoutDir, "index.json")).json();
  const roots = layoutIndex.manifests as Descriptor[];
  if (!roots || roots.length === 0) {
    throw new Error("index.json of the OCI layout has no manifests");
  }
  // BuildKit writes one index.json entry per --tag, all with the same digest.
  if (new Set(roots.map((r) => r.digest)).size > 1) {
    console.warn("OCI layout has multiple different root manifests, picking the first one");
  }
  const root = roots[0];
  await walk(root);
  console.log(`Found ${blobs.size} blobs and ${manifests.size} manifests, root ${root.digest}`);

  const concurrency = +(process.env["PUSH_CONCURRENCY"] ?? 5);
  if (isNaN(concurrency)) throw new Error("PUSH_CONCURRENCY is not a number");

  // Largest blobs first so the long uploads overlap with the small ones.
  const pool = plimit(concurrency);
  const sortedBlobs = [...blobs.entries()].sort((a, b) => b[1] - a[1]);
  await Promise.all(
    sortedBlobs.map(([digest, size]) =>
      pool(() => withRetries(digest, () => client.pushBlob(digest, file(blobPath(digest)).stream(), size))),
    ),
  );

  // Children first (Map keeps insertion order), then the root under its digest and every tag.
  const pushManifest = (reference: string, manifest: { mediaType: string; raw: Buffer }) =>
    withRetries(`manifest ${reference}`, () => client.pushManifest(reference, manifest.mediaType, manifest.raw));

  for (const [digest, manifest] of manifests) {
    if (digest !== root.digest) await pushManifest(digest, manifest);
  }
  const rootManifest = manifests.get(root.digest)!;
  await pushManifest(root.digest, rootManifest);
  for (const tag of tags) await pushManifest(tag, rootManifest);

  console.log(`OK ${imageHost}/${repository} tags=${tags.join(",")} digest=${root.digest}`);
}
