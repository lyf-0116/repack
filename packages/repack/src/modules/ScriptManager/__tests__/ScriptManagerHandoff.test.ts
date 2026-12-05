import NativeScriptManager from '../NativeScriptManager.js';
import { Script } from '../Script.js';
import { ScriptManager } from '../ScriptManager.js';

jest.mock('../NativeScriptManager.js', () => ({
  loadScript: jest.fn(),
  prefetchScript: jest.fn(),
  invalidateScripts: jest.fn(),
  NormalizedScriptLocatorHTTPMethod: {
    GET: 'GET',
    POST: 'POST',
  },
  NormalizedScriptLocatorSignatureVerificationMode: {
    STRICT: 'strict',
    LAX: 'lax',
    OFF: 'off',
  },
}));

const webpackRequire = () => [];

webpackRequire.i = [] as any[];
webpackRequire.l = () => {};
webpackRequire.u = (id: string) => `${id}.chunk.bundle`;
webpackRequire.p = () => '';
webpackRequire.repack = {
  shared: { scriptManager: undefined, enqueuedResolvers: [] },
};

globalThis.__webpack_require__ = webpackRequire;

const CACHE_STORAGE_KEY = 'Repack.ScriptManager.Cache.v4.release';

class FakeCache {
  data: Record<string, string> = {};

  async setItem(key: string, value: string) {
    this.data[key] = value;
  }

  async getItem(key: string) {
    return this.data[key] ?? null;
  }

  async removeItem(key: string) {
    delete this.data[key];
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForMockCall(
  mock: jest.Mock,
  callCount = 1,
  timeoutMs = 2000
) {
  const startedAt = Date.now();
  while (mock.mock.calls.length < callCount) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(
        `Timed out waiting for mock call (${mock.mock.calls.length}/${callCount})`
      );
    }
    await tick(5);
  }
}

function readPersistedCache(cache: FakeCache): Record<string, unknown> {
  return JSON.parse(cache.data[CACHE_STORAGE_KEY] ?? '{}') as Record<
    string,
    unknown
  >;
}

beforeEach(() => {
  jest.resetAllMocks();
  ScriptManager.init();

  // mirror ScriptManager.test.ts: route handleError through the error event
  // and rethrow so failed loads reject their promises
  // @ts-expect-error private method
  ScriptManager.shared.handleError = (error, message, ...args) => {
    ScriptManager.shared.emit('error', { message, args, originalError: error });
    throw error;
  };
});

afterEach(() => {
  globalThis.__webpack_require__.repack.shared.scriptManager = undefined;
});

describe('ScriptManager prefetch/load handoff and cache generations', () => {
  it('hands an in-flight prefetch over to concurrent loads and executes once', async () => {
    const cache = new FakeCache();
    ScriptManager.shared.setStorage(cache);

    const resolver = jest.fn(async (scriptId: string) => ({
      url: Script.getRemoteURL(scriptId),
      cache: true,
    }));
    ScriptManager.shared.addResolver(resolver);

    const prefetchGate = deferred<null>();
    const loadCalls: Array<{ scriptId: string; fetch?: boolean }> = [];
    jest
      .mocked(NativeScriptManager.prefetchScript)
      .mockReturnValue(prefetchGate.promise);
    jest
      .mocked(NativeScriptManager.loadScript)
      .mockImplementation(async (scriptId, locator) => {
        loadCalls.push({ scriptId, fetch: locator.fetch });
        return null;
      });

    const prefetchPromise = ScriptManager.shared.prefetchScript('miniApp');
    await waitForMockCall(jest.mocked(NativeScriptManager.prefetchScript));

    // Two page loads arrive while the prefetch is still downloading.
    const loadPromise1 = ScriptManager.shared.loadScript('miniApp');
    const loadPromise2 = ScriptManager.shared.loadScript('miniApp');

    prefetchGate.resolve(null);
    await Promise.all([prefetchPromise, loadPromise1, loadPromise2]);

    // The prefetch downloads once and the handoff wave executes the chunk
    // once from the prefetched file (fetch: false), never twice.
    expect(NativeScriptManager.prefetchScript).toHaveBeenCalledTimes(1);
    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]).toEqual({ scriptId: 'miniApp', fetch: false });
    // prefetch resolves once; the handed-off load re-resolves to pick up the
    // cache entry written by the prefetch.
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(
      (
        ScriptManager.shared as unknown as {
          scriptsPromises: Record<string, unknown>;
        }
      ).scriptsPromises.miniApp
    ).toBeUndefined();
  });

  it('matches caller-prefixed uniqueId by bare scriptId and drops stale cache writes', async () => {
    const cache = new FakeCache();
    ScriptManager.shared.setStorage(cache);

    ScriptManager.shared.addResolver(async (scriptId) => ({
      url: Script.getRemoteURL(scriptId),
      cache: true,
    }));

    // First load with a caller writes the `main_miniApp` cache key.
    jest.mocked(NativeScriptManager.loadScript).mockResolvedValue(null);
    await ScriptManager.shared.loadScript('miniApp', 'main');
    expect(
      (ScriptManager.shared as unknown as { cache: Record<string, unknown> })
        .cache.main_miniApp
    ).toBeDefined();

    // Start another load for the same uniqueId and hold it in the native call
    // so its cache write lands after invalidation.
    const loadGate = deferred<null>();
    const loadMock = jest
      .mocked(NativeScriptManager.loadScript)
      .mockImplementation(() => loadGate.promise);

    const staleLoad = ScriptManager.shared.loadScript('miniApp', 'main');
    await waitForMockCall(loadMock, 2);

    // Invalidate using the bare script id - the table key is caller-prefixed.
    const invalidated = await ScriptManager.shared.invalidateScripts([
      'miniApp',
    ]);

    expect(invalidated).toEqual(['miniApp']);
    expect(
      (ScriptManager.shared as unknown as { cache: Record<string, unknown> })
        .cache.main_miniApp
    ).toBeUndefined();
    expect(readPersistedCache(cache).main_miniApp).toBeUndefined();
    // Native invalidation keeps receiving the caller-provided ids.
    expect(NativeScriptManager.invalidateScripts).toHaveBeenCalledWith([
      'miniApp',
    ]);

    // The in-flight load finishes and tries to write its old-generation cache.
    loadGate.resolve(null);
    await staleLoad;

    // The stale updateCache/saveCache were discarded: the deleted key is not
    // resurrected in memory or in the persisted whole-table snapshot.
    expect(
      (ScriptManager.shared as unknown as { cache: Record<string, unknown> })
        .cache.main_miniApp
    ).toBeUndefined();
    expect(readPersistedCache(cache)).toEqual({});

    // The next load has no cache and fetches again with the new generation.
    loadMock.mockImplementation(async () => null);
    await ScriptManager.shared.loadScript('miniApp', 'main');

    expect(loadMock).toHaveBeenCalledTimes(3);
    expect(loadMock.mock.lastCall?.[1].fetch).toBe(true);
    expect(readPersistedCache(cache).main_miniApp).toBeDefined();
  });

  it('releases a failed prefetch handoff entry so the next load fetches again', async () => {
    const cache = new FakeCache();
    ScriptManager.shared.setStorage(cache);

    const resolver = jest.fn(async (scriptId: string) => ({
      url: Script.getRemoteURL(scriptId),
      cache: true,
    }));
    ScriptManager.shared.addResolver(resolver);

    const prefetchGate = deferred<null>();
    jest
      .mocked(NativeScriptManager.prefetchScript)
      .mockReturnValue(prefetchGate.promise);
    const loadScriptMock = jest
      .mocked(NativeScriptManager.loadScript)
      .mockResolvedValue(null);

    const prefetchPromise = ScriptManager.shared.prefetchScript('miniApp');
    await waitForMockCall(jest.mocked(NativeScriptManager.prefetchScript));

    const handedOffLoad = ScriptManager.shared.loadScript('miniApp');

    prefetchGate.reject(new Error('prefetch network failure'));
    const outcomes = await Promise.allSettled([prefetchPromise, handedOffLoad]);

    expect(outcomes[0].status).toBe('rejected');
    expect(outcomes[1].status).toBe('rejected');
    expect(
      (
        ScriptManager.shared as unknown as {
          scriptsPromises: Record<string, unknown>;
        }
      ).scriptsPromises.miniApp
    ).toBeUndefined();
    expect(Object.keys(cache.data)).toHaveLength(0);

    // The failed entry was released (generation stays untouched): a retry
    // runs the resolver and fetches instead of joining the dead promise.
    jest.mocked(NativeScriptManager.prefetchScript).mockResolvedValue(null);
    await ScriptManager.shared.loadScript('miniApp');

    expect(resolver).toHaveBeenCalledTimes(2);
    expect(NativeScriptManager.loadScript).toHaveBeenCalledTimes(1);
    expect(loadScriptMock.mock.lastCall?.[1].fetch).toBe(true);
  });

  it('clears every caller-prefixed uniqueId when invalidating without ids', async () => {
    const cache = new FakeCache();
    ScriptManager.shared.setStorage(cache);

    ScriptManager.shared.addResolver(async (scriptId) => ({
      url: Script.getRemoteURL(scriptId),
      cache: true,
    }));
    jest.mocked(NativeScriptManager.loadScript).mockResolvedValue(null);

    await ScriptManager.shared.loadScript('chunk-a', 'main');
    await ScriptManager.shared.loadScript('chunk-b');

    const manager = ScriptManager.shared as unknown as {
      cache: Record<string, unknown>;
      scriptsPromises: Record<string, unknown>;
    };
    expect(Object.keys(manager.cache).sort()).toEqual([
      'chunk-b',
      'main_chunk-a',
    ]);

    await ScriptManager.shared.invalidateScripts();

    expect(manager.cache).toEqual({});
    expect(manager.scriptsPromises).toEqual({});
    expect(readPersistedCache(cache)).toEqual({});
    expect(NativeScriptManager.invalidateScripts).toHaveBeenCalledWith([]);
  });
});
