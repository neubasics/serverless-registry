import { describe, expect, test } from "vitest";
import { parseRepositoriesClaim, repositoryMatchesScope } from "../src/repository-scope";

describe("parseRepositoriesClaim", () => {
  test.each([
    ["a wildcard", ["*"]],
    ["a nested wildcard", ["acme/*"]],
    ["a deep nested wildcard", ["acme/tools/*"]],
    ["a single-segment exact name", ["app"]],
    ["an exact name", ["tools/app"]],
    ["a multi-segment exact name", ["acme/tools/cli"]],
    ["mixed entries", ["acme/*", "tools/app"]],
    ["several wildcards", ["acme/*", "tools/*"]],
    ["a wildcard alongside other entries", ["*", "acme/*"]],
  ])("accepts %s", (_label, value) => {
    expect(parseRepositoriesClaim(value)).not.toBeNull();
  });

  test.each([[["*"]], [["acme/*", "tools/app"]], [["acme/tools/cli"]]])(
    "returns the entries unchanged for %j",
    (value) => {
      expect(parseRepositoriesClaim(value)).toEqual(value);
    },
  );

  test.each([
    ["missing claim", undefined],
    ["null claim", null],
    ["empty array", []],
    ["a string instead of an array", "acme/app"],
    ["an object", { 0: "acme/app" }],
    ["a non-string entry", ["acme/app", 42]],
    ["an empty entry", [""]],
    ["a bare slash wildcard", ["/*"]],
    ["a wildcard in the middle", ["acme/*/app"]],
    ["a bare star prefix", ["ac*"]],
  ])("rejects %s", (_label, value) => {
    expect(parseRepositoriesClaim(value)).toBeNull();
  });
});

describe("repositoryMatchesScope", () => {
  test.each([
    ["acme/app", ["*"]],
    ["anything", ["*"]],
    ["acme/app", ["acme/*"]],
    ["acme/tools/cli", ["acme/*"]],
    ["acme/app", ["acme/app"]],
    ["tools/app", ["tools/app", "acme/*"]],
    ["acme/app", ["tools/app", "acme/*"]],
  ])("matches %s against %j", (repository, scope) => {
    expect(repositoryMatchesScope(repository, scope)).toBe(true);
  });

  test.each([
    ["acme", ["acme/*"]],
    ["acme-other/x", ["acme/*"]],
    ["acmex", ["acme/*"]],
    ["acme/app2", ["acme/app"]],
    ["acme/application", ["acme/app"]],
    ["acme/app/sub", ["acme/app"]],
    ["acme/app", []],
    ["tools/other", ["tools/app", "acme/*"]],
  ])("does not match %s against %j", (repository, scope) => {
    expect(repositoryMatchesScope(repository, scope)).toBe(false);
  });
});
