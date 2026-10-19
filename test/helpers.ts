import { expect } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../index";
import type { Env } from "../index";
import jwt from "@tsndr/cloudflare-worker-jwt";
import { RegistryTokens, importKeyFromBase64, newRegistryTokens } from "../src/token";
import type { RegistryAuthProtocolTokenPayload } from "../src/auth";
import { symlinkHeader } from "../src/registry/r2";

export const REGISTRY_HOST = "registry.com";
export const BLOB_DIGEST = `sha256:${"a".repeat(64)}`;

export const request = (method: string, path: string, headers: Record<string, string> = {}): Request =>
  new Request(new URL(`https://${REGISTRY_HOST}${path}`), { method, headers });

export const basicAuth = (token: string): string => `Basic ${btoa(`v0:${token}`)}`;

export const authorizedGet = (path: string, token: string): Request =>
  request("GET", path, { Authorization: basicAuth(token) });

export const send = async (r: Request, testEnv: Env): Promise<Response> => {
  const ctx = createExecutionContext();
  const res = await worker.fetch(r, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res as Response;
};

export const mint = (privateKey: string, caps: ("pull" | "push")[], repositories: string[]): Promise<string> =>
  new RegistryTokens(null, null).createToken("acct", caps, 30, privateKey, `https://${REGISTRY_HOST}`, repositories);

export const mainKeyEnv = async (
  scope: string[],
  caps: ("pull" | "push")[] = ["pull"],
): Promise<{ testEnv: Env; token: string }> => {
  const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
  const testEnv = { ...env, JWT_REGISTRY_TOKENS_PUBLIC_KEY: publicKey } as Env;
  return { testEnv, token: await mint(privateKey, caps, scope) };
};

export const seedManifests = async (repositories: string[]): Promise<void> => {
  for (const repository of repositories) {
    await (env as Env).REGISTRY.put(`${repository}/manifests/latest`, "{}");
  }
};

export const seedSymlinkedBlob = async (): Promise<void> => {
  const bucket = (env as Env).REGISTRY;
  await bucket.put(`other/src/blobs/${BLOB_DIGEST}`, "layer-bytes");
  await bucket.put(`acme/app/blobs/${BLOB_DIGEST}`, `other/src/blobs/${BLOB_DIGEST}`, {
    customMetadata: { [symlinkHeader]: "other/src" },
  });
};

export const catalogPage = async (
  path: string,
  token: string,
  testEnv: Env,
): Promise<{ repositories: string[]; next: string | null }> => {
  const res = await send(authorizedGet(path, token), testEnv);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { repositories: string[] };
  const target = res.headers.get("Link")?.split(";")[0].trim() ?? "";
  return { repositories: body.repositories, next: target === "" ? null : target };
};

export const pathOf = (link: string | null): string => {
  const url = new URL(link ?? `https://${REGISTRY_HOST}/`);
  return url.pathname + url.search;
};

export const signRaw = (privateKey: string, claims: Record<string, unknown>): Promise<string> =>
  jwt.sign(claims, importKeyFromBase64(privateKey), { algorithm: "ES256" });

export const validClaims = (): Record<string, unknown> => ({
  username: "v0",
  account_id: "acct",
  capabilities: ["pull"],
  aud: REGISTRY_HOST,
  exp: Math.floor(Date.now() / 1000) + 3600,
  repositories: ["*"],
});

export const verifyWith = async (
  token: string,
  mainKey: string | undefined,
  readOnlyKey: string | undefined,
  r: Request = request("GET", "/v2/acme/app/manifests/latest"),
): Promise<{ verified: boolean; payload: RegistryAuthProtocolTokenPayload | null }> =>
  (await newRegistryTokens(mainKey, readOnlyKey)).verifyToken(r, token);

export const readOnlyKeyEnv = async (): Promise<{ testEnv: Env; privateKey: string; publicKey: string }> => {
  const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
  const testEnv = { ...env, JWT_REGISTRY_TOKENS_READ_ONLY_PUBLIC_KEY: publicKey } as Env;
  return { testEnv, privateKey, publicKey };
};
