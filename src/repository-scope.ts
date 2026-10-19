const ALL_REPOSITORIES = "*";
const NESTED_SUFFIX = "/*";

export const unrestrictedScope = (): string[] => [ALL_REPOSITORIES];

export const noAccessScope = (): string[] => [];

const isValidScopeEntry = (entry: string): boolean => {
  if (entry === ALL_REPOSITORIES) {
    return true;
  }
  const name = entry.endsWith(NESTED_SUFFIX) ? entry.slice(0, -NESTED_SUFFIX.length) : entry;
  return name.length > 0 && !name.includes("*");
};

const isScopeClaim = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((entry) => typeof entry === "string" && isValidScopeEntry(entry));

/** Returns the claim when it is a non-empty array of well-formed patterns, otherwise null. */
export const parseRepositoriesClaim = (value: unknown): string[] | null => (isScopeClaim(value) ? value : null);

const entryMatches = (entry: string, repository: string): boolean => {
  if (entry === ALL_REPOSITORIES) {
    return true;
  }
  if (entry.endsWith(NESTED_SUFFIX)) {
    const prefix = entry.slice(0, -1);
    return repository.startsWith(prefix) && repository.length > prefix.length;
  }
  return repository === entry;
};

/** Matches whole path segments: "acme/*" matches "acme/app" but not "acme" or "acme-other/app". */
export const repositoryMatchesScope = (repository: string, scope: string[]): boolean =>
  scope.some((entry) => entryMatches(entry, repository));

export const scopeIsUnrestricted = (scope: string[]): boolean => scope.includes(ALL_REPOSITORIES);
