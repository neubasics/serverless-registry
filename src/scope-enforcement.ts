import type { RegistryAuthProtocolTokenPayload } from "./auth";
import { noAccessScope, repositoryMatchesScope, scopeIsUnrestricted, unrestrictedScope } from "./repository-scope";

export type RequestedRepositories =
  { kind: "none" } | { kind: "catalog" } | { kind: "unknown" } | { kind: "repositories"; names: string[] };

const V2_PREFIX = "/v2/";
const CATALOG_PATH = "/v2/_catalog";

// Names may contain slashes, so each pattern captures the name by anchoring on the known tail.
const repositoryRoutes: { pattern: RegExp; mountCapable: boolean }[] = [
  { pattern: /^(.+)\/manifests\/[^/]+$/, mountCapable: false },
  { pattern: /^(.+)\/referrers\/[^/]+$/, mountCapable: false },
  { pattern: /^(.+)\/blobs\/uploads(?:\/[^/]*)?$/, mountCapable: true },
  { pattern: /^(.+)\/blobs\/[^/]+$/, mountCapable: false },
  { pattern: /^(.+)\/tags\/list$/, mountCapable: false },
  { pattern: /^(.+)\/gc$/, mountCapable: false },
];

/** A cross-repository mount reads from `from`, so that repository is returned alongside the target. */
export const requestedRepositories = (request: Request): RequestedRepositories => {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === "/v2" || pathname === V2_PREFIX) {
    return { kind: "none" };
  }
  if (pathname === CATALOG_PATH) {
    return { kind: "catalog" };
  }
  if (!pathname.startsWith(V2_PREFIX)) {
    return { kind: "unknown" };
  }

  const relative = pathname.slice(V2_PREFIX.length);
  for (const route of repositoryRoutes) {
    const name = route.pattern.exec(relative)?.[1];
    if (!name) {
      continue;
    }
    const mountSource = request.method === "POST" && route.mountCapable ? url.searchParams.get("from") : null;
    return { kind: "repositories", names: mountSource === null ? [name] : [name, mountSource] };
  }

  return { kind: "unknown" };
};

export const isRequestAuthorized = (request: Request, scope: string[]): boolean => {
  if (scopeIsUnrestricted(scope)) {
    return true;
  }

  const requested = requestedRepositories(request);
  switch (requested.kind) {
    case "none":
    case "catalog":
      return true;
    case "unknown":
      return false;
    case "repositories":
      return requested.names.every((name) => repositoryMatchesScope(name, scope));
  }
};

/** Basic-auth payloads carry no `repositories` claim and stay unrestricted. */
export const scopeOfPayload = (payload: RegistryAuthProtocolTokenPayload | null | undefined): string[] =>
  payload?.repositories ?? unrestrictedScope();

// Keyed by request, not stored on the shared `env`, so concurrent requests cannot see each other's scope.
const requestScopes = new WeakMap<Request, string[]>();

export const setRequestScope = (request: Request, scope: string[]): void => {
  requestScopes.set(request, scope);
};

/** A request that never had a scope recorded gets no access. */
export const requestScope = (request: Request): string[] => requestScopes.get(request) ?? noAccessScope();
