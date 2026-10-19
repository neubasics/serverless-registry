import { describe, expect, test } from "vitest";
import { RegistryTokens } from "../src/token";
import { mint, request, signRaw, validClaims, verifyWith } from "./helpers";

const MANIFEST = "/v2/acme/app/manifests/latest";

describe("read-only key verification", () => {
  test("capabilities are forced to pull", async () => {
    const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
    const token = await mint(privateKey, ["pull", "push"], ["*"]);
    const result = await verifyWith(token, undefined, publicKey);
    expect(result.payload?.capabilities).toEqual(["pull"]);
  });

  test("a token without exp is rejected", async () => {
    const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
    const { exp: _exp, ...claims } = validClaims();
    const result = await verifyWith(await signRaw(privateKey, claims), undefined, publicKey);
    expect(result.verified).toBe(false);
  });

  test("a token signed by an unknown key is rejected", async () => {
    const [, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
    const [otherPrivateKey] = await RegistryTokens.createPrivateAndPublicKey();
    const token = await mint(otherPrivateKey, ["pull"], ["*"]);
    expect((await verifyWith(token, undefined, publicKey)).verified).toBe(false);
  });

  test("the main key still grants push when both keys are set", async () => {
    const [mainPrivate, mainPublic] = await RegistryTokens.createPrivateAndPublicKey();
    const [, readOnlyPublic] = await RegistryTokens.createPrivateAndPublicKey();
    const token = await mint(mainPrivate, ["pull", "push"], ["*"]);
    const result = await verifyWith(token, mainPublic, readOnlyPublic, request("DELETE", MANIFEST));
    expect(result.verified).toBe(true);
  });

  test("the same key in both variables still verifies as the main key", async () => {
    const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
    const token = await mint(privateKey, ["pull", "push"], ["*"]);
    const result = await verifyWith(token, publicKey, publicKey, request("DELETE", MANIFEST));
    expect(result.verified).toBe(true);
  });

  test("the same key in both variables does not make the key read-only", async () => {
    const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
    const token = await mint(privateKey, ["pull", "push"], ["*"]);
    const result = await verifyWith(token, publicKey, publicKey);
    expect(result.payload?.capabilities).toEqual(["pull", "push"]);
  });
});

describe.each([
  ["main key", true],
  ["read-only key", false],
])("repositories claim signed by the %s", (_label, useMainKey) => {
  const verify = async (claims: Record<string, unknown>): Promise<boolean> => {
    const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
    const token = await signRaw(privateKey, claims);
    const result = await (useMainKey
      ? verifyWith(token, publicKey, undefined)
      : verifyWith(token, undefined, publicKey));
    return result.verified;
  };

  test("a valid claim is accepted", async () => {
    expect(await verify(validClaims())).toBe(true);
  });

  test.each([
    ["missing", undefined],
    ["empty", []],
    ["a string", "acme/app"],
    ["holding a non-string", ["acme/app", 1]],
    ["holding a wildcard in the middle", ["acme/*/app"]],
  ])("is rejected when %s", async (_name, repositories) => {
    expect(await verify({ ...validClaims(), repositories })).toBe(false);
  });
});

describe("malformed keys", () => {
  test("a malformed read-only key does not throw and rejects tokens", async () => {
    const [privateKey] = await RegistryTokens.createPrivateAndPublicKey();
    const token = await mint(privateKey, ["pull"], ["*"]);
    expect((await verifyWith(token, undefined, "!!!not-base64")).verified).toBe(false);
  });

  test("a malformed main key does not break a valid read-only key", async () => {
    const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
    const token = await mint(privateKey, ["pull"], ["*"]);
    expect((await verifyWith(token, "garbage", publicKey)).verified).toBe(true);
  });
});

describe("createToken", () => {
  test.each([[[]], [[""]], [["ac*"]], [["/*"]]])("rejects repositories %j", async (repositories) => {
    const [privateKey] = await RegistryTokens.createPrivateAndPublicKey();
    await expect(mint(privateKey, ["pull"], repositories)).rejects.toThrow();
  });

  test("records the repositories in the token", async () => {
    const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
    const token = await mint(privateKey, ["pull"], ["acme/*"]);
    expect((await verifyWith(token, publicKey, undefined)).payload?.repositories).toEqual(["acme/*"]);
  });
});

describe("exp is required for every token", () => {
  test.each([
    ["main key", true],
    ["read-only key", false],
  ])("a token without exp signed by the %s is rejected", async (_label, useMainKey) => {
    const [privateKey, publicKey] = await RegistryTokens.createPrivateAndPublicKey();
    const { exp: _exp, ...claims } = validClaims();
    const token = await signRaw(privateKey, claims);
    const result = await (useMainKey
      ? verifyWith(token, publicKey, undefined)
      : verifyWith(token, undefined, publicKey));
    expect(result.verified).toBe(false);
  });
});
