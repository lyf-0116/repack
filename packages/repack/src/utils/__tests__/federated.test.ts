import { Federated } from '../federated.js';

interface FakeContainer {
  __isInitialized: boolean;
  init: jest.Mock;
  get: jest.Mock;
}

const evaluateRemoteLoader = (
  loaderCode: string,
  scriptManager: {
    loadScript: jest.Mock;
    addResolver: jest.Mock;
  },
  providedSelf?: Record<string, FakeContainer | undefined>
) => {
  const shared: Record<string, unknown> = {
    scriptManager,
    enqueuedResolvers: [],
  };

  const webpackRequire = Object.assign((id: string) => `module-${id}`, {
    repack: { shared },
    u: (id: string) => `${id}.chunk.bundle`,
  });

  const self: Record<string, FakeContainer | undefined> = providedSelf ?? {};

  // The generated code is a `promise new Promise(...)` expression: wrap it in
  // a function that provides the globals the runtime would have in a bundle.
  const executableLoader = loaderCode.replace(
    /^promise new Promise/,
    'return new Promise'
  );

  // eslint-disable-next-line no-new-func
  const factory = new Function(
    '__wp_require__',
    '__fake_self__',
    `return (function () {
      var __webpack_require__ = __wp_require__;
      var self = __fake_self__;
      ${executableLoader}
    })();`
  ) as (
    webpackRequireArg: unknown,
    selfArg: Record<string, FakeContainer | undefined>
  ) => Promise<{ init: (scope: unknown) => unknown; get: () => unknown }>;

  return {
    remotePromise: factory(webpackRequire, self),
    self,
    shared,
  };
};

describe('Federated.createRemote', () => {
  it('initializes the remote container only once for concurrent init calls', async () => {
    const container: FakeContainer = {
      __isInitialized: false,
      init: jest.fn(() => Promise.resolve()),
      get: jest.fn(),
    };

    const scriptManager = {
      loadScript: jest.fn(async () => {
        selfHolder.self.MiniApp = container;
      }),
      addResolver: jest.fn(),
    };

    const selfHolder: { self: Record<string, FakeContainer | undefined> } = {
      self: {},
    };

    const { remotePromise } = evaluateRemoteLoader(
      Federated.createRemote(
        'MiniApp@https://example.com/MiniApp.container.bundle'
      ),
      scriptManager,
      selfHolder.self
    );

    const remote = await remotePromise;

    await Promise.all([remote.init({ react: {} }), remote.init({ react: {} })]);

    expect(scriptManager.loadScript).toHaveBeenCalledTimes(1);
    expect(container.init).toHaveBeenCalledTimes(1);
  });

  it('allows re-initialization after a failed init attempt', async () => {
    const container: FakeContainer = {
      __isInitialized: false,
      init: jest
        .fn()
        .mockRejectedValueOnce(new Error('unsatisfied singleton'))
        .mockResolvedValueOnce(undefined),
      get: jest.fn(),
    };

    const scriptManager = {
      loadScript: jest.fn(async () => {
        selfHolder.self.MiniApp = container;
      }),
      addResolver: jest.fn(),
    };

    const selfHolder: { self: Record<string, FakeContainer | undefined> } = {
      self: {},
    };

    const { remotePromise } = evaluateRemoteLoader(
      Federated.createRemote('MiniApp@dynamic'),
      scriptManager,
      selfHolder.self
    );

    const remote = await remotePromise;

    await expect(remote.init({ react: {} })).rejects.toThrow(
      'unsatisfied singleton'
    );

    expect(container.__isInitialized).toBe(false);

    await expect(remote.init({ react: {} })).resolves.toBeUndefined();
    expect(container.init).toHaveBeenCalledTimes(2);
  });
});
