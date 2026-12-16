import fetchNode from "node-fetch";
import { ReadableLimiter } from "./limiter";

export function resolveProto(): "http" | "https" {
  const proto = process.env["INSECURE_HTTP_PUSH"] === "true" ? "http" : "https";
  if (proto === "http") console.error("!! Using plain HTTP !!");
  return proto;
}

export function basicAuth(username: string | undefined, password: string | undefined): string {
  return `Basic ${btoa(`${username}:${password}`)}`;
}

export async function withRetries<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const maxRetries = +(process.env["MAX_RETRIES"] ?? 3);
  if (isNaN(maxRetries)) throw new Error("MAX_RETRIES is not a number");

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      console.error(label, "failed, attempts left:", maxRetries - attempt, err);
    }
  }
  throw lastError;
}

export type RegistryClientOptions = {
  proto: "http" | "https";
  host: string;
  // repository without leading slash, e.g. "app" or "team/app"
  repository: string;
  cred: string;
};

export function createRegistryClient({ proto, host, repository, cred }: RegistryClientOptions) {
  const baseURL = `${proto}://${host}/v2/${repository}`;

  const parseLocation = (location: string) => (location.startsWith("/") ? `${proto}://${host}${location}` : location);

  async function pushBlob(digest: string, readableStream: ReadableStream, totalSize: number): Promise<void> {
    const headers = new Headers({ authorization: cred });
    const existsURL = `${baseURL}/blobs/${digest}`;
    const exists = await fetch(existsURL, { headers, method: "HEAD" });
    if (!exists.ok && exists.status !== 404) {
      throw new Error(`${existsURL} responded ${exists.status}: ${await exists.text()}`);
    }
    if (exists.ok) {
      console.log(`${digest} already exists...`);
      return;
    }

    const createUploadURL = `${baseURL}/blobs/uploads/`;
    const created = await fetch(createUploadURL, { headers, method: "POST" });
    if (!created.ok) throw new Error(`${createUploadURL} responded ${created.status}: ${await created.text()}`);

    const maxChunkLength = +(created.headers.get("oci-chunk-max-length") ?? 100 * 1024 * 1024);
    if (isNaN(maxChunkLength)) throw new Error("oci-chunk-max-length header is malformed (not a number)");

    const uploadId = created.headers.get("docker-upload-uuid");
    if (uploadId === null) throw new Error("Docker-Upload-UUID not defined in headers");

    const reader = readableStream.getReader();
    let location = created.headers.get("location") ?? `/v2/${repository}/blobs/uploads/${uploadId}`;
    const maxToWrite = Math.min(maxChunkLength, totalSize);
    let end = maxToWrite;
    let written = 0;
    let previous: ReadableLimiter | undefined;
    let left = totalSize;
    while (left > 0) {
      const range = `0-${Math.min(end, totalSize) - 1}`;
      const current = new ReadableLimiter(reader as ReadableStreamDefaultReader, maxToWrite, previous);
      const patchURL = parseLocation(location);
      // node-fetch because Bun doesn't allow setting a custom Content-Length.
      // https://github.com/oven-sh/bun/issues/10507
      const patched = await fetchNode(patchURL, {
        method: "PATCH",
        body: current,
        headers: new Headers({
          "range": range,
          "authorization": cred,
          "content-length": `${Math.min(left, maxToWrite)}`,
        }),
      });
      if (!patched.ok) {
        throw new Error(`uploading chunk ${patchURL} returned ${patched.status}: ${await patched.text()}`);
      }

      const rangeResponse = patched.headers.get("range");
      if (rangeResponse !== range) throw new Error(`unexpected Range header ${rangeResponse}, expected ${range}`);

      previous = current;
      left -= current.written;
      written += current.written;
      end += current.written;
      location = patched.headers.get("location") ?? location;
      if (left != 0) console.log(`${digest}: ${left} upload bytes left.`);
    }

    const uploadURL = new URL(parseLocation(location));
    uploadURL.searchParams.append("digest", digest);
    const done = await fetch(uploadURL.toString(), {
      method: "PUT",
      headers: new Headers({ Range: `0-${written - 1}`, Authorization: cred }),
    });
    if (!done.ok) throw new Error(`${uploadURL.toString()} failed with ${done.status}: ${await done.text()}`);
    console.log("Pushed", digest);
  }

  async function pushManifest(reference: string, mediaType: string, body: string | Uint8Array): Promise<void> {
    const url = `${baseURL}/manifests/${reference}`;
    const response = await fetch(url, {
      method: "PUT",
      headers: { "authorization": cred, "content-type": mediaType },
      body,
    });
    if (!response.ok) throw new Error(`manifest upload ${url} returned ${response.status}: ${await response.text()}`);
    console.log("Pushed manifest", reference);
  }

  return { pushBlob, pushManifest };
}
