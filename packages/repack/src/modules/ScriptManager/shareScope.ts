import semver from 'semver';

export interface ShareScopeVersionEntry {
  version?: string;
  requiredVersion?: string | false;
  singleton?: boolean;
  strictVersion?: boolean;
  loaded?: boolean | 1;
  loading?: boolean | 1;
  get?: () => unknown;
  from?: string;
}

export type ShareScope = Record<
  string,
  Record<string, ShareScopeVersionEntry> | undefined
>;

/**
 * Checks whether every singleton registered in the share scope whose version
 * is actually loaded satisfies all `requiredVersion` ranges requested for it.
 *
 * Module Federation only warns when a loaded singleton does not satisfy a
 * remote's `requiredVersion`. On React Native this typically surfaces later as
 * a hook-count mismatch / white screen, so verify it eagerly before the remote
 * screen renders. Entries without a usable semver range are skipped rather than
 * producing false positives.
 */
export function assertSingletonVersionsSatisfied(
  shareScope: ShareScope | undefined,
  containerName: string
): void {
  if (!shareScope) {
    return;
  }

  for (const [packageName, versions] of Object.entries(shareScope)) {
    if (!versions) {
      continue;
    }

    const versionEntries = Object.values(versions);
    const isSingleton = versionEntries.some((entry) => entry.singleton);

    if (!isSingleton) {
      continue;
    }

    const loadedEntry = versionEntries.find(
      (entry) => entry.loaded && entry.version
    );

    if (!loadedEntry?.version) {
      continue;
    }

    for (const entry of versionEntries) {
      if (
        typeof entry.requiredVersion !== 'string' ||
        entry.requiredVersion === '*'
      ) {
        continue;
      }

      if (
        semver.valid(loadedEntry.version) &&
        semver.validRange(entry.requiredVersion) &&
        !semver.satisfies(loadedEntry.version, entry.requiredVersion, {
          includePrerelease: true,
        })
      ) {
        throw new Error(
          `[Repack/Federated] Shared singleton "${packageName}" version ${loadedEntry.version} ` +
            `does not satisfy required version ${entry.requiredVersion} requested by "${containerName}". ` +
            'Align the dependency versions between the shell and the remote container.'
        );
      }
    }
  }
}
