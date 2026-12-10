import type * as RepackClient from '../ScriptManager/index.js';
import type { MFRuntimePlugin } from './types.js';

const RepackCorePlugin: () => MFRuntimePlugin = () => ({
  name: 'repack-core-plugin',
  loadEntry: async ({ remoteInfo }) => {
    const client = require('../ScriptManager/index.js') as typeof RepackClient;
    const { ScriptManager, getWebpackContext } = client;
    const { entry, entryGlobalName } = remoteInfo;

    const shared = __webpack_require__.repack
      .shared as typeof __webpack_require__.repack.shared & {
      loadEntryPromises?: Map<string, Promise<unknown>>;
    };

    if (!shared.loadEntryPromises) {
      shared.loadEntryPromises = new Map<string, Promise<unknown>>();
    }

    const loadEntryPromises = shared.loadEntryPromises;

    const existing = loadEntryPromises.get(entryGlobalName);
    if (existing) {
      return existing;
    }

    const loading = (async () => {
      try {
        await ScriptManager.shared.loadScript(
          entryGlobalName,
          undefined,
          getWebpackContext(),
          entry
        );

        // @ts-expect-error
        if (!globalThis[entryGlobalName]) {
          throw new Error(
            `Remote entry "${entryGlobalName}" was evaluated but no container was registered globally`
          );
        }

        // @ts-expect-error
        return globalThis[entryGlobalName];
      } catch (error) {
        // Drop the cached attempt so a retry after a network failure loads
        // the entry again instead of replaying the rejected promise.
        loadEntryPromises.delete(entryGlobalName);
        console.error(`Failed to load remote entry: ${entryGlobalName}`);
        throw error;
      }
    })();

    loadEntryPromises.set(entryGlobalName, loading);
    return loading;
  },
  generatePreloadAssets: async () => {
    // noop for compatibility
    return Promise.resolve({
      cssAssets: [],
      jsAssetsWithoutEntry: [],
      entryAssets: [],
    });
  },
});

export default RepackCorePlugin;
