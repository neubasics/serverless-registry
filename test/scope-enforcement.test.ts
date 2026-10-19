import { afterEach, describe, expect, test } from "vitest";
import { reset } from "cloudflare:test";
import {
  isRequestAuthorized,
  requestScope,
  requestedRepositories,
  scopeOfPayload,
  setRequestScope,
} from "../src/scope-enforcement";
import { BLOB_DIGEST, request } from "./helpers";

afterEach(async () => {
  await reset();
});

const MOUNT = "/v2/acme/app/blobs/uploads/?mount=sha256:abc";

describe("requestedRepositories", () => {
  test.each([
    ["a manifest read", "GET", "/v2/acme/tools/cli/manifests/latest", ["acme/tools/cli"]],
    ["a blob read", "GET", `/v2/acme/app/blobs/${BLOB_DIGEST}`, ["acme/app"]],
    ["gc", "POST", "/v2/acme/app/gc", ["acme/app"]],
    ["referrers", "GET", `/v2/acme/app/referrers/${BLOB_DIGEST}`, ["acme/app"]],
    ["tags list", "GET", "/v2/acme/app/tags/list", ["acme/app"]],
    ["a mount, adding the from repository", "POST", `${MOUNT}&from=other/src`, ["acme/app", "other/src"]],
    ["a non-POST upload, ignoring from", "GET", "/v2/acme/app/blobs/uploads/id?from=other/src", ["acme/app"]],
  ])("names the repositories for %s", (_label, method, path, names) => {
    expect(requestedRepositories(request(method, path))).toEqual({ kind: "repositories", names });
  });

  test.each([
    ["_catalog", "/v2/_catalog", "catalog"],
    ["/v2/", "/v2/", "none"],
    ["an unrecognised path", "/v2/acme/app/unknown", "unknown"],
    ["a path outside /v2/", "/other", "unknown"],
  ])("classifies %s as %s", (_label, path, kind) => {
    expect(requestedRepositories(request("GET", path))).toEqual({ kind });
  });
});

describe("isRequestAuthorized", () => {
  test.each([
    ["a wildcard scope on an unknown path", "GET", "/v2/anything/unknown", ["*"]],
    ["an in-scope repository", "GET", "/v2/acme/app/manifests/latest", ["acme/*"]],
    ["a mount with both repositories in scope", "POST", `${MOUNT}&from=acme/src`, ["acme/*"]],
    ["/v2/ with a scoped token", "GET", "/v2/", ["acme/*"]],
    ["_catalog with a scoped token", "GET", "/v2/_catalog", ["acme/*"]],
  ])("allows %s", (_label, method, path, scope) => {
    expect(isRequestAuthorized(request(method, path), scope)).toBe(true);
  });

  test.each([
    ["an out-of-scope repository", "GET", "/v2/other/app/manifests/latest", ["acme/*"]],
    ["a mount whose from repository is out of scope", "POST", `${MOUNT}&from=other/src`, ["acme/*"]],
    ["an unknown path with a scoped token", "GET", "/v2/acme/app/unknown", ["acme/*"]],
    ["a sibling sharing the name prefix", "GET", "/v2/acme/app2/manifests/latest", ["acme/app"]],
  ])("denies %s", (_label, method, path, scope) => {
    expect(isRequestAuthorized(request(method, path), scope)).toBe(false);
  });
});

describe("request scope", () => {
  test("a request with no recorded scope has no access", () => {
    expect(requestScope(request("GET", "/v2/"))).toEqual([]);
  });

  test("a recorded scope is returned for that request", () => {
    const r = request("GET", "/v2/");
    setRequestScope(r, ["acme/*"]);
    expect(requestScope(r)).toEqual(["acme/*"]);
  });

  test("a recorded scope does not leak to another request", () => {
    setRequestScope(request("GET", "/v2/"), ["acme/*"]);
    expect(requestScope(request("GET", "/v2/"))).toEqual([]);
  });

  test("a payload without a repositories claim is unrestricted", () => {
    expect(scopeOfPayload(null)).toEqual(["*"]);
  });

  test("a payload repositories claim is used as the scope", () => {
    const payload = {
      username: "v0",
      account_id: "a",
      capabilities: ["pull" as const],
      exp: 1,
      aud: "x",
      repositories: ["acme/*"],
    };
    expect(scopeOfPayload(payload)).toEqual(["acme/*"]);
  });
});
