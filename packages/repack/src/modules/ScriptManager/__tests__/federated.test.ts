import { Federated } from '../federated.js';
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

// The federated runtime reads the container from the global `self`.
(globalThis as any).self = globalThis;

declare global {
  // eslint-disable-next-line no-var
  var __webpack_share_scopes__: Record<string, any>;
  // eslint-disable-next-line no-var
  var __webpack_init_sharing__: (scope: string) => Promise<void>;
}

const CONTAINER_NAME = 'MiniApp';
const EXPOSED_MODULE = './MiniAppNavigator';

const createContainer = () => {
  const factory = jest.fn(() => ({ default: 'MiniAppNavigator' }));

  const container = {
    __isInitialized: false,
    init: jest.fn(() => {
      container.__isInitialized = true;
      return Promise.resolve();
    }),
    get: jest.fn(() => Promise.resolve(factory)),
  };

  return { container, factory };
};

describe('Federated.importModule', () => {
  beforeEach(() => {
    ScriptManager.init();

    globalThis.__webpack_share_scopes__ = {};
    globalThis.__webpack_init_sharing__ = jest.fn(() => Promise.resolve());
    delete (globalThis as any)[CONTAINER_NAME];
    delete globalThis.__webpack_require__.repack.shared.federationState;

    ScriptManager.shared.addResolver(async (scriptId) => ({
      url: `https://cdn.example.com/${scriptId}.container.bundle`,
    }));
  });

  afterEach(() => {
    globalThis.__webpack_require__.repack.shared.scriptManager = undefined;
    jest.restoreAllMocks();
  });

  it('initializes share scope, container and module factory exactly once for concurrent imports', async () => {
    const { container, factory } = createContainer();
    (globalThis as any)[CONTAINER_NAME] = container;

    const loadScriptSpy = jest
      .spyOn(ScriptManager.shared, 'loadScript')
      .mockResolvedValue(undefined);

    const [first, second] = await Promise.all([
      Federated.importModule(CONTAINER_NAME, EXPOSED_MODULE),
      Federated.importModule(CONTAINER_NAME, EXPOSED_MODULE),
    ]);

    expect(globalThis.__webpack_init_sharing__).toHaveBeenCalledTimes(1);
    expect(loadScriptSpy).not.toHaveBeenCalled();
    expect(container.init).toHaveBeenCalledTimes(1);
    expect(container.get).toHaveBeenCalledTimes(2);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(first).toEqual(second);
  });

  it('never exposes a half-initialized share scope while the first import is still running', async () => {
    let resolveSharing: () => void = () => {};
    globalThis.__webpack_init_sharing__ = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSharing = resolve;
        })
    );

    const { container } = createContainer();
    const loadScriptSpy = jest
      .spyOn(ScriptManager.shared, 'loadScript')
      .mockImplementation(() => {
        (globalThis as any)[CONTAINER_NAME] = container;
        return Promise.resolve();
      });

    const firstImport = Federated.importModule(CONTAINER_NAME, EXPOSED_MODULE);
    const secondImport = Federated.importModule(CONTAINER_NAME, EXPOSED_MODULE);

    await Promise.resolve();

    expect(globalThis.__webpack_init_sharing__).toHaveBeenCalledTimes(1);
    expect(loadScriptSpy).not.toHaveBeenCalled();
    expect(container.init).not.toHaveBeenCalled();

    resolveSharing();

    await Promise.all([firstImport, secondImport]);

    expect(loadScriptSpy).toHaveBeenCalledTimes(1);
    expect(container.init).toHaveBeenCalledTimes(1);
  });

  it('throws before rendering when a loaded singleton does not satisfy a required version', async () => {
    const { container } = createContainer();
    (globalThis as any)[CONTAINER_NAME] = container;

    jest.spyOn(ScriptManager.shared, 'loadScript').mockResolvedValue(undefined);

    globalThis.__webpack_share_scopes__ = {
      default: {
        react: {
          '18.2.0': {
            version: '18.2.0',
            singleton: true,
            loaded: true,
            requiredVersion: '^18.2.0',
          },
          '19.0.0': {
            version: '19.0.0',
            singleton: true,
            requiredVersion: '^19.0.0',
            from: CONTAINER_NAME,
          },
        },
      },
    };

    await expect(
      Federated.importModule(CONTAINER_NAME, EXPOSED_MODULE)
    ).rejects.toThrow(
      /Shared singleton "react" version 18\.2\.0 does not satisfy required version \^19\.0\.0/
    );

    expect(container.init).not.toHaveBeenCalled();
  });

  it('allows a retry after a failed container load to connect to the shared scope', async () => {
    const { container } = createContainer();
    const loadScriptSpy = jest
      .spyOn(ScriptManager.shared, 'loadScript')
      .mockRejectedValueOnce(new Error('NetworkFailure'))
      .mockImplementationOnce(() => {
        (globalThis as any)[CONTAINER_NAME] = container;
        return Promise.resolve();
      });

    await expect(
      Federated.importModule(CONTAINER_NAME, EXPOSED_MODULE)
    ).rejects.toThrow('NetworkFailure');

    const exports = await Federated.importModule(
      CONTAINER_NAME,
      EXPOSED_MODULE
    );

    expect(loadScriptSpy).toHaveBeenCalledTimes(2);
    expect(container.init).toHaveBeenCalledTimes(1);
    expect(exports).toEqual({ default: 'MiniAppNavigator' });
  });
});
