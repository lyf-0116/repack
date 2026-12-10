import { ScriptManager } from './ScriptManager.js';
import {
  assertSingletonVersionsSatisfied,
  type ShareScope,
} from './shareScope.js';

interface FederationSingleFlightState {
  sharing: Record<string, Promise<void> | undefined>;
  containerLoad: Record<string, Promise<void> | undefined>;
  containerInit: Record<string, Promise<void> | undefined>;
}

function getSingleFlightState(): FederationSingleFlightState {
  const shared = __webpack_require__.repack
    .shared as typeof __webpack_require__.repack.shared & {
    federationState?: FederationSingleFlightState;
  };

  if (!shared.federationState) {
    shared.federationState = {
      sharing: {},
      containerLoad: {},
      containerInit: {},
    };
  }

  return shared.federationState;
}

/**
 * Namespace for runtime utilities for Module Federation.
 */
export namespace Federated {
  /**
   * @deprecated
   *
   * Resolves URL to a container or a chunk when using Module Federation,
   * based on given `scriptId` and `caller`.
   */
  export type URLResolver = (
    scriptId: string,
    caller?: string
  ) =>
    | string
    | ((webpackContext: RepackRuntimeGlobals.WebpackRequire) => string)
    | undefined;

  /**
   * @deprecated
   *
   * Configuration options for {@link createURLResolver} for Module Federation.
   * Allows to configure how created {@link URLResolver} will behave.
   */
  export interface URLResolverConfig {
    /**
     * A Module Federation container names to URL templates mapping.
     *
     * The key in the object is a container name and the value is a template
     * that will be used to resolve a URL.
     *
     * Accepted template params:
     * - `[name]` - Container name
     * - `[ext]` - Container extension, eg: `.container.bundle`
     *
     * You can omit `[ext]`, if you're using custom extension, in which case, you should
     * provide extension explicitly. When using custom extension, it's recommended to
     * provide a URL template for chunks as well using `chunks` property.
     *
     * @example
     * ```ts
     * {
     *   containers: {
     *     app1: 'http://localhost:9000/[name][ext]'
     *   }
     * }
     * ```
     */
    containers: Record<string, string>;

    /**
     * An optional Module Federation container names to URL templates mapping.
     *
     * The key in the object is a container names and the value is a template
     * that will be used to resolve a __chunk__ URL for that container.
     *
     * Specifying this property is useful if:
     * - containers have custom extension (different from `.container.bundle`)
     * - chunks have custom extensions (different from `.chunk.bundle`)
     * - chunks have different URL that containers
     *
     * When this property is left unspecified, the template URLs are inferred from
     * `containers` property. The following:
     * ```
     * {
     *   containers: {
     *     app1: 'http://localhost:9000/[name][ext]
     *     app2: 'http://localhost:9000/[name].js
     *   },
     * }
     * ```
     * is equivalent to:
     * ```ts
     * {
     *   containers: {
     *     app1: 'http://localhost:9000/[name][ext]',
     *     app2: 'http://localhost:9000/[name].js',
     *   },
     *   chunks: {
     *     app1: 'http://localhost:9000/[name][ext]',
     *     app2: 'http://localhost:9000/[name].js',
     *   },
     * }
     * ```
     *
     * Accepted template params:
     * - `[name]` - Container name
     * - `[ext]` - Chunk extension, eg: `.chunk.bundle`
     *
     * @example
     * ```ts
     * {
     *   containers: {
     *     app1: 'http://localhost:9000/[name].container.js',
     *   },
     *   chunks: {
     *     app1: 'http://localhost:9000/chunks/[name][ext]',
     *   }
     * }
     * ```
     */
    chunks?: Record<string, string>;
  }

  /**
   * @deprecated
   *
   * Creates URL resolver for Module Federation from provided config.
   *
   * @example
   * ```ts
   * import { ScriptManager, Script, Federated } from '@callstack/repack/client';
   *
   * const resolveURL = Federated.createURLResolver({
   *   containers: {
   *     app1: 'http://localhost:9001/[name][ext]',
   *     app2: 'http://localhost:9002/[name].container.js',
   *   },
   *   chunks: {
   *     app2: 'http://localhost:9002/chunks/[name][ext]',
   *   },
   * });
   *
   * ScriptManager.shared.addResolver(async (scriptId, caller) => {
   *   let url;
   *   if (caller === 'main') {
   *     url = __DEV__
   *       ? Script.getDevServerURL(scriptId)
   *       : Script.getRemoteURL(`http://localhost:9000/${scriptId}`);
   *   } else {
   *     url = resolveURL(scriptId, caller);
   *   }
   *
   *   if (!url) {
   *     return undefined;
   *   }
   *
   *   return {
   *     url,
   *     query: {
   *       platform: Platform.OS,
   *     },
   *   };
   * });
   * ```
   *
   * `createURLResolver` is a abstraction over {@link Script.getRemoteURL},
   * for example:
   * ```ts
   * import { ScriptManager, Federated } from '@callstack/repack/client';
   *
   * ScriptManager.shared.addResolver((scriptId, caller) => {
   *   const resolveURL = Federated.createURLResolver({
   *     containers: {
   *       app1: 'http://localhost:9000/[name][ext]',
   *     },
   *   });
   *
   *   return {
   *     url: resolveURL(scriptId, caller);
   *   };
   * });
   * ```
   * is equivalent to:
   * ```ts
   * import { ScriptManager, Script } from '@callstack/repack/client';
   *
   * ScriptManager.shared.addResolver(async (scriptId, caller) => {
   *   if (scriptId === 'app1') {
   *     return {
   *       url: 'http://localhost:9000/app1.container.bundle',
   *     };
   *   }
   *
   *   if (caller === 'app1') {
   *     return {
   *       url: Script.getRemoteURL(`http://localhost:9000/${scriptId}`),
   *     };
   *   }
   * });
   * ```
   *
   * @param config Configuration for the resolver.
   * @param containerExt Extension of container bundles. Defaults to `.container.bundle`.
   * @returns A resolver function which will try to resolve URL based on given `scriptId` and `caller`.
   */
  export function createURLResolver(
    config: Federated.URLResolverConfig,
    containerExt = '.container.bundle'
  ): Federated.URLResolver {
    const resolvers: Record<string, Federated.URLResolver> = {};

    for (const key in config.containers) {
      resolvers[key] = (scriptId: string, caller?: string) => {
        if (scriptId === key) {
          const url = config.containers[key]
            .replace(/\[name\]/g, scriptId)
            .replace(/\[ext\]/g, containerExt);
          return url;
        }

        if (caller === key) {
          const url = (config.chunks?.[key] ?? config.containers[key]).replace(
            /\[name\]/g,
            scriptId
          );

          if (url.includes('[ext]')) {
            return (webpackContext: RepackRuntimeGlobals.WebpackRequire) =>
              webpackContext.u(url.replace(/\[ext\]/g, ''));
          }

          return url;
        }

        return undefined;
      };
    }

    return (scriptId, caller) => {
      const resolver =
        (caller ? resolvers[caller] : undefined) ?? resolvers[scriptId];

      return resolver(scriptId, caller);
    };
  }

  declare function __webpack_init_sharing__(scope: string): Promise<void>;
  declare let __webpack_share_scopes__: Record<string, any>;
  declare let self: Record<string, any>;

  function initializeShareScope(scope: string): Promise<void> {
    if (!__webpack_share_scopes__[scope]) {
      __webpack_share_scopes__[scope] = {} as ShareScope;
    }

    const shareScope = __webpack_share_scopes__[scope];
    const { sharing: sharingInitPromises } = getSingleFlightState();

    if (!sharingInitPromises[scope]) {
      // Initializes the share scope.
      // This fills it with known provided modules from this build and all remotes.
      sharingInitPromises[scope] = __webpack_init_sharing__(scope)
        .then(() => {
          shareScope.__isInitialized = true;
        })
        .catch((error) => {
          delete sharingInitPromises[scope];
          throw error;
        });
    }

    return sharingInitPromises[scope]!;
  }

  function loadContainer(containerName: string): Promise<void> {
    if (self[containerName]) {
      return Promise.resolve();
    }

    const { containerLoad: containerLoadPromises } = getSingleFlightState();

    if (!containerLoadPromises[containerName]) {
      containerLoadPromises[containerName] = ScriptManager.shared
        .loadScript(containerName)
        .catch((error) => {
          // Do not cache a failed load: a retry after a network failure must
          // re-download and connect the container to the shared singletons.
          delete containerLoadPromises[containerName];
          throw error;
        });
    }

    return containerLoadPromises[containerName]!;
  }

  function initializeContainer(
    containerName: string,
    scope: string
  ): Promise<void> {
    const { containerInit: containerInitPromises } = getSingleFlightState();

    if (!containerInitPromises[containerName]) {
      const shareScope = __webpack_share_scopes__[scope];

      containerInitPromises[containerName] = Promise.resolve()
        .then(() => {
          assertSingletonVersionsSatisfied(shareScope, containerName);

          const container = self[containerName];

          if (!container.__isInitialized) {
            container.__isInitialized = true;
            // Initialize the container, it may provide shared modules
            return container.init(shareScope);
          }
        })
        .catch((error) => {
          // Allow re-running init after a failed attempt instead of leaving
          // the container permanently marked as initialized.
          const container = self[containerName];
          if (container) {
            container.__isInitialized = false;
          }
          delete containerInitPromises[containerName];
          throw error;
        });
    }

    return containerInitPromises[containerName]!;
  }

  /**
   * @deprecated
   *
   * Dynamically imports module from a Module Federation container. Similar to `import('file')`, but
   * specific to Module Federation. Calling `importModule` will create an async boundary.
   *
   * Container will be evaluated only once. If you use `importModule` for the same container twice,
   * the container will be loaded and evaluated only on the first import.
   *
   * Under the hood, `importModule` will call `ScriptManager.shared.loadScript(containerName)`.
   * This means, a resolver must be added with `ScriptManager.shared.addResolver(...)` beforehand and provided proper
   * resolution logic to resolve URL based on the `containerName`.
   *
   * @param containerName Name of the container - should be the same name provided to
   * `webpack.container.ModuleFederationPlugin` in `library.name`.
   * @param module Full name with extension of the module to import from the container - only modules
   * exposed in `exposes` in `webpack.container.ModuleFederationPlugin` can be used.
   * @param scope Optional, scope for sharing modules between containers. Defaults to `'default'`.
   * @returns Exports of given `module` from given container.
   *
   * @example
   * ```ts
   * import * as React from 'react';
   * import { Federated } from '@callstack/repack/client';
   *
   * const Button = React.lazy(() => Federated.importModule('my-components', './Button.js'));
   *
   * const myUtil = await Federated.importModule('my-lib', './myUtil.js');
   * ```
   */
  export async function importModule<Exports = any>(
    containerName: string,
    module: string,
    scope = 'default'
  ): Promise<Exports> {
    // Each step is single-flighted: two entries tapping into the same
    // container concurrently (e.g. prefetch + navigation) must observe the
    // same initialization promise rather than a half-ready share scope.
    await initializeShareScope(scope);
    await loadContainer(containerName);
    await initializeContainer(containerName, scope);

    // Do not use `const container = self[containerName];` here. Once container is loaded
    // `container` reference is not updated, so `container.__isInitialized`
    // will crash the application, because of reading property from `undefined`.
    const container = self[containerName];
    const factory = await container.get(module);
    const exports = factory();
    return exports;
  }
}
