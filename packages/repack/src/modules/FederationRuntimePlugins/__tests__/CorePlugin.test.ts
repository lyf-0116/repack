import { ScriptManager } from '../../ScriptManager/index.js';
import RepackCorePlugin from '../CorePlugin.js';

// Mock NativeScriptManager methods but keep the actual ScriptManager implementation
jest.mock('../../ScriptManager/NativeScriptManager.js', () => ({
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

// Get a reference to the mocked loadScript function
const mockedNativeLoadScript = jest.requireMock(
  '../../ScriptManager/NativeScriptManager.js'
).loadScript;

const webpackRequireMock = () => [];

webpackRequireMock.i = [] as any[];
webpackRequireMock.l = () => {};
webpackRequireMock.u = (id: string) => `${id}.chunk.bundle`;
webpackRequireMock.p = () => '';
webpackRequireMock.repack = {
  shared: { scriptManager: undefined, enqueuedResolvers: [] },
};

globalThis.__webpack_require__ = webpackRequireMock;

const mockRemoteInfo = {
  name: 'remote1',
  entry: 'https://placeholder.com/remoteEntry.js',
  entryGlobalName: 'remote1_container',
};

const flushMicrotasks = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

describe('RepackCorePlugin', () => {
  beforeEach(() => {
    ScriptManager.init();

    // mock the error handler to disable polluting the console
    // @ts-expect-error private method
    ScriptManager.shared.handleError = () => {
      throw new Error('mocked error');
    };

    ScriptManager.shared.addResolver(async (scriptId) => ({
      url: `https://example.com/${scriptId}.bundle`,
    }));
  });

  afterEach(() => {
    jest.resetAllMocks();
    jest.restoreAllMocks();

    // reset ScriptManager instance
    webpackRequireMock.repack.shared.scriptManager = undefined;
    delete (webpackRequireMock.repack.shared as Record<string, unknown>)
      .loadEntryPromises;

    // @ts-expect-error remote entry global variable
    delete globalThis[mockRemoteInfo.entryGlobalName];
  });

  it('should load a remote entry', async () => {
    const plugin = RepackCorePlugin();

    mockedNativeLoadScript.mockImplementationOnce((scriptId: string) => {
      // @ts-expect-error remotes are loaded into the global scope
      globalThis[scriptId] = { get: jest.fn(), init: jest.fn() };
      return Promise.resolve();
    });

    jest.spyOn(ScriptManager.shared, 'loadScript');
    const result = await plugin.loadEntry!({
      remoteInfo: mockRemoteInfo,
    } as any);

    expect(ScriptManager.shared.loadScript).toHaveBeenCalledWith(
      mockRemoteInfo.entryGlobalName,
      undefined,
      webpackRequireMock,
      mockRemoteInfo.entry
    );

    // Verify that the function returns the global variable
    expect(result).toEqual({
      get: expect.any(Function),
      init: expect.any(Function),
    });
  });

  it('should handle failure to load a remote entry', async () => {
    const plugin = RepackCorePlugin();

    mockedNativeLoadScript.mockRejectedValueOnce(
      new Error('Failed to load script')
    );

    jest.spyOn(console, 'error').mockImplementationOnce(() => {});
    await expect(
      plugin.loadEntry!({ remoteInfo: mockRemoteInfo } as any)
    ).rejects.toThrow('mocked error');
    expect(console.error).toHaveBeenCalledWith(
      `Failed to load remote entry: ${mockRemoteInfo.entryGlobalName}`
    );
  });

  it('should retry loading a remote entry after a failed attempt', async () => {
    const plugin = RepackCorePlugin();

    ScriptManager.shared.addResolver(async (scriptId) => {
      if (scriptId === mockRemoteInfo.entryGlobalName) {
        return { url: mockRemoteInfo.entry };
      }
    });

    mockedNativeLoadScript
      .mockRejectedValueOnce(new Error('Failed to load script'))
      .mockImplementationOnce((scriptId: string) => {
        // @ts-expect-error remotes are loaded into the global scope
        globalThis[scriptId] = { get: jest.fn(), init: jest.fn() };
        return Promise.resolve();
      });

    jest.spyOn(console, 'error').mockImplementationOnce(() => {});

    await expect(
      plugin.loadEntry!({ remoteInfo: mockRemoteInfo } as any)
    ).rejects.toThrow('mocked error');

    const result = await plugin.loadEntry!({
      remoteInfo: mockRemoteInfo,
    } as any);

    expect(mockedNativeLoadScript).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      get: expect.any(Function),
      init: expect.any(Function),
    });
  });

  it('should join concurrent loadEntry calls into a single load', async () => {
    const plugin = RepackCorePlugin();

    ScriptManager.shared.addResolver(async (scriptId) => {
      if (scriptId === mockRemoteInfo.entryGlobalName) {
        return { url: mockRemoteInfo.entry };
      }
    });

    let resolveNativeLoad: (value: unknown) => void = () => {};
    mockedNativeLoadScript.mockImplementationOnce(
      (scriptId: string) =>
        new Promise((resolve) => {
          resolveNativeLoad = () => {
            // @ts-expect-error remotes are loaded into the global scope
            globalThis[scriptId] = { get: jest.fn(), init: jest.fn() };
            resolve(null);
          };
        })
    );

    const first = plugin.loadEntry!({ remoteInfo: mockRemoteInfo } as any);
    const second = plugin.loadEntry!({ remoteInfo: mockRemoteInfo } as any);

    await flushMicrotasks();
    expect(mockedNativeLoadScript).toHaveBeenCalledTimes(1);

    resolveNativeLoad(null);

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(mockedNativeLoadScript).toHaveBeenCalledTimes(1);
    expect(firstResult).toEqual(secondResult);
  });

  it('should handle failure to expose the remote entry in the global scope', async () => {
    const plugin = RepackCorePlugin();

    mockedNativeLoadScript.mockResolvedValueOnce();

    jest.spyOn(console, 'error').mockImplementationOnce(() => {});
    await expect(
      plugin.loadEntry!({ remoteInfo: mockRemoteInfo } as any)
    ).rejects.toThrow('no container was registered globally');
    expect(console.error).toHaveBeenCalledWith(
      `Failed to load remote entry: ${mockRemoteInfo.entryGlobalName}`
    );
  });

  it('should provide a noop generatePreloadAssets implementation', async () => {
    const plugin = RepackCorePlugin();

    const result = await plugin.generatePreloadAssets!({} as any);

    expect(result).toHaveProperty('cssAssets');
    expect(result).toHaveProperty('jsAssetsWithoutEntry');
    expect(result).toHaveProperty('entryAssets');
  });
});
