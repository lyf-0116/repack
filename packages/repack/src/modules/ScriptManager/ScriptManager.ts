import EventEmitter from 'events';
import { AsyncSeriesBailHook, AsyncSeriesWaterfallHook } from 'tapable';
import { getWebpackContext } from './getWebpackContext.js';
import NativeScriptManager, {
  type NormalizedScriptLocator,
} from './NativeScriptManager.js';
import { Script } from './Script.js';
import type {
  ScriptLocator,
  ScriptLocatorResolver,
  StorageApi,
} from './types.js';

type Cache = Record<
  string,
  Pick<NormalizedScriptLocator, 'method' | 'url' | 'query' | 'headers' | 'body'>
>;

/**
 * A promise stored in {@link ScriptManager.scriptsPromises}.
 *
 * The `isPrefetch` flag marks an in-flight prefetch entry that a `loadScript`
 * can hand off to. The entry stays a plain `Promise` so tooling
 * (e.g. the DevTools call tracer/inspector) can observe its state.
 */
type ScriptPromiseEntry = Promise<void> & {
  isPrefetch?: boolean;
};

type ScriptsPromises = Record<string, ScriptPromiseEntry | undefined>;

const DEFAULT_RESOLVER_PRIORITY = 2;
const DEFAULT_RESOLVER_KEY = '__default__';

const CACHE_NAME = 'Repack.ScriptManager.Cache';
const CACHE_VERSION = 'v4';
const CACHE_ENV = __DEV__ ? 'debug' : 'release';

const CACHE_KEY = [CACHE_NAME, CACHE_VERSION, CACHE_ENV].join('.');

const LOADING_ERROR_CODES = [
  // android
  'NetworkFailure',
  'RequestFailure',
  // ios
  'ScriptDownloadFailure',
];

type MaybePromise<T> = T | Promise<T>;

function promisify<T extends (...args: any[]) => any>(fn: T) {
  return async (...args: Parameters<T>) => fn(...args);
}

/* Options for resolver when adding it to a `ScriptManager`. */
export interface ResolverOptions {
  /**
   * Priority of the resolver. Defaults to `2`.
   * Resolvers are called based on the highest priority,
   * so higher the number, the higher priority the resolver gets.
   */
  priority?: number;
  /**
   * Unique key to identify the resolver.
   * If not provided, the resolver will be added unconditionally.
   * If provided, the new resolver will be replace the existing one configured with the same `uniqueKey`.
   */
  key?: string;
}

interface ResolveScriptOptions {
  scriptId: string;
  caller?: string;
  webpackContext: RepackRuntimeGlobals.WebpackRequire;
  referenceUrl?: string;
}

interface LoadScriptOptions extends ResolveScriptOptions {}

interface ResolveHookOptions {
  options: ResolveScriptOptions;
  resolvers: Array<[string, string | number, ScriptLocatorResolver]>;
}

interface BeforeResolveHookOptions {
  options: ResolveScriptOptions;
}

interface AfterResolveHookOptions {
  options: ResolveScriptOptions;
  locator: ScriptLocator;
}

interface ErrorResolveHookOptions {
  options: ResolveScriptOptions;
  error: Error;
}

interface BeforeLoadHookOptions {
  options: LoadScriptOptions;
  script: Script;
}

interface LoadHookOptions {
  options: LoadScriptOptions;
  script: Script;
  loadScript: (
    scriptId?: string,
    locator?: NormalizedScriptLocator & { retryDelay?: number; retry?: number }
  ) => Promise<void>;
}

interface AfterLoadHookOptions {
  options: LoadScriptOptions;
  script: Script;
}

interface ErrorLoadHookOptions {
  options: LoadScriptOptions;
  error: Error;
}

/**
 * A manager to ease resolution, downloading and executing additional code from:
 * - arbitrary JavaScript scripts
 * - Webpack chunks
 * - Webpack bundles
 * - Webpack MF containers
 *
 * ScriptManager is globally available under `ScriptManager.shared` in main bundle, chunks and containers.
 *
 * Use `ScriptManager.shared` instead of creating new instance of `ScriptManager`.
 *
 * This API is mainly useful, if you are working with any form of Code Splitting.
 *
 * `ScriptManager` is also an `EventEmitter` and emits the following events:
 * - `resolving` with `{ scriptId, caller }`
 * - `resolved` with `scriptId: string, caller?: string, locator: NormalizedScriptLocator, cache: boolean`
 * - `prefetching` with `scriptId: string, caller?: string, locator: NormalizedScriptLocator, cache: boolean`
 * - `loading` with `scriptId: string, caller?: string, locator: NormalizedScriptLocator, cache: boolean`
 * - `loaded` with `scriptId: string, caller?: string, locator: NormalizedScriptLocator, cache: boolean`
 * - `error` with `error: Error`
 *
 * Example of using this API with async Webpack chunk:
 * ```js
 * import * as React from 'react';
 * import { ScriptManager, Script } from '@callstack/repack/client';
 *
 * ScriptManager.shared.addResolver(async (scriptId) => {
 *   if (__DEV__) {
 *     return {
 *       url: Script.getDevServerURL(scriptId);
 *       cache: false,
 *     };
 *   }
 *
 *   return {
 *     url: Script.getRemoteURL(`http://domain.exaple/apps/${scriptId}`),
 *   };
 * });
 *
 * // ScriptManager.shared.loadScript is called internally when running `import()`
 * const TeacherModule = React.lazy(() => import('./Teacher.js'));
 * const StudentModule = React.lazy(() => import('./Student.js'));
 *
 * export function App({ role }) {
 *   if (role === 'teacher') {
 *     return <TeacherModule />;
 *   }
 *
 *   return <StudentModule />
 * }
 * ```
 */
export class ScriptManager extends EventEmitter {
  static init() {
    if (!__webpack_require__.repack.shared.scriptManager) {
      __webpack_require__.repack.shared.scriptManager = new ScriptManager();
    }
  }

  static get shared(): ScriptManager {
    return __webpack_require__.repack.shared.scriptManager!;
  }

  protected cache: Cache = {};
  protected scriptsPromises: ScriptsPromises = {};
  /**
   * Monotonic invalidation generation per `uniqueId`.
   *
   * Every `invalidateScripts` hit on a uniqueId bumps its generation. Load and
   * prefetch attempts capture the generation they started with; cache writes
   * from an older generation are discarded so an in-flight attempt cannot
   * resurrect keys that invalidation just removed.
   */
  protected cacheGenerations: Record<string, number> = {};
  protected cacheInitialized = false;
  protected resolvers: Array<[string, string | number, ScriptLocatorResolver]> =
    [];
  protected storage?: StorageApi;

  /**
   * Constructs instance of `ScriptManager`.
   *
   * __Should not be called directly__ - use `ScriptManager.shared`.
   *
   * @internal
   */
  protected constructor(private nativeScriptManager = NativeScriptManager) {
    super();

    if (!nativeScriptManager) {
      throw new Error(
        'repack react-native module was not found.' +
          (__DEV__ ? ' Did you forget to update native dependencies?' : '')
      );
    }

    if (__webpack_require__.repack.shared.scriptManager) {
      throw new Error(
        'ScriptManager was already instantiated. Use ScriptManager.shared instead.'
      );
    }

    __webpack_require__.repack.shared.scriptManager = this;

    const enqueuedResolvers =
      __webpack_require__.repack.shared.enqueuedResolvers;
    while (enqueuedResolvers.length) {
      // process deferred resolvers in First-In-First-Out (FIFO) order to maintain
      // the sequence in which they were registered before ScriptManager initialization
      const [resolver, options] = enqueuedResolvers.shift()!;
      this.addResolver(resolver, options);
    }
  }

  private hookMap = {
    beforeResolve: new AsyncSeriesWaterfallHook<
      BeforeResolveHookOptions,
      BeforeResolveHookOptions
    >(['args']),
    resolve: new AsyncSeriesBailHook<
      ResolveHookOptions,
      ScriptLocator | undefined
    >(['args']),
    afterResolve: new AsyncSeriesWaterfallHook<
      AfterResolveHookOptions,
      AfterResolveHookOptions
    >(['args']),
    errorResolve: new AsyncSeriesBailHook<
      ErrorResolveHookOptions,
      ScriptLocator | undefined
    >(['args']),
    beforeLoad: new AsyncSeriesWaterfallHook<
      BeforeLoadHookOptions,
      BeforeLoadHookOptions
    >(['args']),
    load: new AsyncSeriesBailHook<LoadHookOptions, boolean>(['args']),
    afterLoad: new AsyncSeriesWaterfallHook<
      AfterLoadHookOptions,
      AfterLoadHookOptions
    >(['args']),
    errorLoad: new AsyncSeriesBailHook<ErrorLoadHookOptions, boolean>(['args']),
  };

  public hooks = {
    beforeResolve: (
      fn: (
        args: BeforeResolveHookOptions
      ) => MaybePromise<BeforeResolveHookOptions>
    ) => this.hookMap.beforeResolve.tapPromise('beforeResolve', promisify(fn)),
    resolve: (
      fn: (args: ResolveHookOptions) => MaybePromise<ScriptLocator | undefined>
    ) => this.hookMap.resolve.tapPromise('resolve', promisify(fn)),
    afterResolve: (
      fn: (
        args: AfterResolveHookOptions
      ) => MaybePromise<AfterResolveHookOptions>
    ) => this.hookMap.afterResolve.tapPromise('afterResolve', promisify(fn)),
    errorResolve: (
      fn: (
        args: ErrorResolveHookOptions
      ) => MaybePromise<ScriptLocator | undefined | void>
    ) => this.hookMap.errorResolve.tapPromise('errorResolve', promisify(fn)),
    beforeLoad: (
      fn: (args: BeforeLoadHookOptions) => MaybePromise<BeforeLoadHookOptions>
    ) => this.hookMap.beforeLoad.tapPromise('beforeLoad', promisify(fn)),
    load: (fn: (args: LoadHookOptions) => MaybePromise<boolean>) =>
      this.hookMap.load.tapPromise('load', promisify(fn)),
    afterLoad: (
      fn: (args: AfterLoadHookOptions) => MaybePromise<AfterLoadHookOptions>
    ) => this.hookMap.afterLoad.tapPromise('afterLoad', promisify(fn)),
    errorLoad: (
      fn: (
        args: ErrorLoadHookOptions
      ) => MaybePromise<boolean | undefined | void>
    ) => this.hookMap.errorLoad.tapPromise('errorLoad', promisify(fn)),
  };

  /**
   * Sets a storage backend to cache resolved scripts locator data.
   *
   * The stored data is used to detect if scripts locator data of previously downloaded
   * script hasn't changed to avoid over-fetching the script.
   *
   * @param storage Implementation of storage functions.
   */
  setStorage(storage?: StorageApi) {
    this.storage = storage;
  }

  /**
   * Adds new script locator resolver.
   *
   * Resolver is an async function to resolve script locator data - in other words, it's a function to
   * tell the {@link ScriptManager} how to fetch the script.
   *
   * There's no limitation on what logic you can run inside this function - it can include:
   * - fetching/loading remote config
   * - fetching/loading feature flags
   * - fetching/loading A/B testing data
   * - calling native modules
   * - running arbitrary logic
   *
   * @param resolver Resolver function to add.
   * @param options Resolver options.
   */
  addResolver(resolver: ScriptLocatorResolver, options: ResolverOptions = {}) {
    const priority = options.priority ?? DEFAULT_RESOLVER_PRIORITY;
    const uniqueKey = options.key;

    this.resolvers = this.resolvers
      .filter(([key]) => key !== uniqueKey)
      .concat([[uniqueKey ?? DEFAULT_RESOLVER_KEY, priority, resolver]])
      .sort(([, a], [, b]) => Number(b) - Number(a));
  }

  /**
   * Removes previously added resolver.
   *
   * @param resolver Resolver function or resolver's `uniqueKey` to remove.
   * @returns `true` if resolver was found and removed, `false` otherwise.
   */
  removeResolver(resolver: ScriptLocatorResolver | string): boolean {
    let index: number;
    if (typeof resolver === 'string') {
      index = this.resolvers.findIndex(([key]) => key === resolver);
    } else {
      index = this.resolvers.findIndex(([, , item]) => item === resolver);
    }

    if (index > -1) {
      this.resolvers.splice(index, 1);
      return true;
    }
    return false;
  }

  /**
   * Removes all previously added resolvers.
   */
  removeAllResolvers() {
    this.resolvers = [];
  }

  protected async initCache() {
    if (!this.cacheInitialized) {
      const cacheEntry = await this.storage?.getItem(CACHE_KEY);
      this.cache = cacheEntry ? JSON.parse(cacheEntry) : {};
      this.cacheInitialized = true;
    }
  }

  /**
   * Persists the whole cache table as a single JSON snapshot.
   *
   * When `cacheKey`/`generation` are provided, the write is dropped if the
   * key has since been invalidated (its generation was bumped). This prevents
   * a snapshot produced by a stale, in-flight attempt from serializing keys
   * that `invalidateScripts` already removed back into storage.
   */
  protected async saveCache(cacheKey?: string, generation?: number) {
    if (
      cacheKey !== undefined &&
      generation !== undefined &&
      (this.cacheGenerations[cacheKey] ?? 0) !== generation
    ) {
      return;
    }

    await this.storage?.setItem(CACHE_KEY, JSON.stringify(this.cache));
  }

  /**
   * Checks whether a table key (`<caller>_<scriptId>` or bare `<scriptId>`)
   * matches an id passed to {@link invalidateScripts}.
   *
   * Callers (chunk runtime, app buttons, DevTools) usually pass the bare
   * script id while the cache and in-flight tables are keyed by the uniqueId
   * that optionally includes the caller prefix.
   */
  protected matchesUniqueId(uniqueId: string, scriptId: string): boolean {
    return uniqueId === scriptId || uniqueId.endsWith(`_${scriptId}`);
  }

  /**
   * Resolves the script ids requested for invalidation to the concrete
   * uniqueId keys currently present in the cache and in-flight tables.
   */
  protected resolveInvalidatedUniqueIds(scriptIds: string[]): string[] {
    const tableKeys = [
      ...Object.keys(this.cache),
      ...Object.keys(this.scriptsPromises),
    ];
    const matched = new Set<string>();

    for (const scriptId of scriptIds) {
      for (const uniqueId of tableKeys) {
        if (this.matchesUniqueId(uniqueId, scriptId)) {
          matched.add(uniqueId);
        }
      }
    }

    return Array.from(matched);
  }

  protected handleError(error: any, message: string, ...args: any[]): never {
    console.error(message, ...args, { originalError: error });
    this.emit('error', { message, args, originalError: error });
    throw error;
  }

  /**
   * Resolves a {@link Script} instance with normalized locator data.
   *
   * Resolution will use previously added (via `ScriptManager.shared.addResolver(...)`) resolvers
   * in series, util one returns a locator data or will throw if no resolver handled the request.
   *
   * Use `ScriptManager.shared.on('resolving', ({ scriptId, caller }) => { })` to listen for when
   * the script resolution begins.
   *
   * Use `ScriptManager.shared.on('resolved', (script) => { })` to listen for when
   * the script's locator data is resolved.
   *
   * @param scriptId Id of the script to resolve.
   * @param caller Name of the calling script - it can be for example: name of the bundle, chunk or container.
   */
  async resolveScript(
    scriptId: string,
    caller?: string,
    webpackContext?: RepackRuntimeGlobals.WebpackRequire,
    referenceUrl?: string
  ): Promise<Script>;

  // NOTE: Keep declaration and implementation separate
  // to allow for better naming in JSDocs while preventing
  // using the arguments directly in the implementation
  async resolveScript(
    __scriptId: string,
    __caller?: string,
    __webpackContext = getWebpackContext(),
    __referenceUrl?: string
  ): Promise<Script> {
    let options: ResolveScriptOptions = {
      scriptId: __scriptId,
      caller: __caller,
      referenceUrl: __referenceUrl,
      webpackContext: __webpackContext,
    };

    let locator: ScriptLocator | undefined;

    try {
      await this.initCache();

      if (!this.resolvers.length) {
        throw new Error(
          'No script resolvers were added. Did you forget to call `ScriptManager.shared.addResolver(...)`?'
        );
      }

      if (this.hookMap.beforeResolve.isUsed()) {
        ({ options } = await this.hookMap.beforeResolve.promise({ options }));
      }

      this.emit('resolving', {
        scriptId: options.scriptId,
        caller: options.caller,
      });

      if (this.hookMap.resolve.isUsed()) {
        // obtain the result from custom implementation through the resolve hook
        locator = await this.hookMap.resolve.promise({
          options,
          resolvers: this.resolvers,
        });
      } else {
        // obtain the result from default implementation
        for (const [, , resolve] of this.resolvers) {
          const resolvedLocator = await resolve(
            options.scriptId,
            options.caller,
            options.referenceUrl
          );
          if (resolvedLocator) {
            locator = resolvedLocator;
            break;
          }
        }
      }

      if (!locator) {
        throw new Error(
          `No resolver was able to resolve script ${options.scriptId}`
        );
      }

      if (this.hookMap.afterResolve.isUsed()) {
        ({ options, locator } = await this.hookMap.afterResolve.promise({
          options,
          locator,
        }));
      }

      if (typeof locator.url === 'function') {
        locator.url = locator.url(options.webpackContext);
      }
    } catch (error) {
      locator = await this.hookMap.errorResolve.promise({
        options,
        error: error as Error,
      });

      if (!locator) {
        this.handleError(
          error,
          '[ScriptManager] Failed while resolving script locator:',
          { scriptId: options.scriptId, caller: options.caller }
        );
      }
    }

    try {
      const script = await this.createScript(
        options.scriptId,
        options.caller,
        locator
      );
      this.emit('resolved', script.toObject());
      return script;
    } catch (error) {
      this.handleError(error, '[ScriptManager] Failed while creating script:', {
        scriptId: options.scriptId,
        caller: options.caller,
      });
    }
  }

  private async createScript(
    scriptId: string,
    caller: string | undefined,
    locator: ScriptLocator
  ) {
    const script = Script.from({ scriptId, caller }, locator, false);
    const cacheKey = script.locator.uniqueId;

    // Check if user provided a custom shouldUpdateScript function
    if (locator.shouldUpdateScript) {
      // If so, we need to wait for it to resolve
      const fetch = await locator.shouldUpdateScript(
        scriptId,
        caller,
        script.shouldUpdateCache(this.cache[cacheKey])
      );

      // If it returns true, we need to fetch the script
      if (fetch) {
        script.locator.fetch = true;
      }
    } else {
      // If no custom shouldUpdateScript function was provided, we use the default behaviour
      if (!this.cache[cacheKey]) {
        script.locator.fetch = true;
      } else if (script.shouldRefetch(this.cache[cacheKey])) {
        script.locator.fetch = true;
      }
    }

    return script;
  }

  private async updateCache(script: Script, generation: number) {
    const cacheKey = script.locator.uniqueId;

    // A newer invalidation superseded this attempt: drop the write entirely
    // (both the in-memory mutation and the whole-table persistence).
    if ((this.cacheGenerations[cacheKey] ?? 0) !== generation) {
      return;
    }

    if (script.locator.fetch) {
      this.cache[cacheKey] = script.getCacheData();
      await this.saveCache(cacheKey, generation);
    }
  }

  /**
   * Resolves given script's location, downloads and executes it.
   * The execution of the code is handled internally by threading in React Native.
   *
   * Use `ScriptManager.shared.on('loading', (script) => { })` to listen for when
   * the script is about to be loaded.
   *
   * Use `ScriptManager.shared.on('loaded', (script) => { })` to listen for when
   * the script is loaded.
   *
   * @param scriptId Id of the script to load.
   * @param caller Name of the calling script - it can be for example: name of the bundle, chunk or container.
   */
  async loadScript(
    scriptId: string,
    caller?: string,
    webpackContext?: RepackRuntimeGlobals.WebpackRequire,
    referenceUrl?: string
  ): Promise<void>;

  // NOTE: Keep declaration and implementation separate
  // to allow for better naming in JSDocs while preventing
  // using the arguments directly in the implementation
  async loadScript(
    __scriptId: string,
    __caller?: string,
    __webpackContext = getWebpackContext(),
    __referenceUrl?: string
  ) {
    const options: LoadScriptOptions = {
      scriptId: __scriptId,
      caller: __caller,
      referenceUrl: __referenceUrl,
      webpackContext: __webpackContext,
    };

    const uniqueId = Script.getScriptUniqueId(options.scriptId, options.caller);
    const existingEntry = this.scriptsPromises[uniqueId];

    if (existingEntry) {
      if (existingEntry.isPrefetch) {
        // A prefetch for the same uniqueId is still in flight. Hand the
        // in-flight entry over to a single shared load attempt: the load
        // waits for the prefetch phase, then runs the execution pipeline
        // once. Concurrent loadScript calls join the same entry instead of
        // each registering their own and executing the chunk again.
        return this.createLoadEntry(options, existingEntry);
      }

      // An existing load attempt already owns the entry: join it.
      return existingEntry;
    }

    return this.createLoadEntry(options);
  }

  /**
   * Creates and registers the shared in-flight entry for a `loadScript` call.
   *
   * When `waitForPrefetch` is provided (the entry is taking over a prefetch),
   * the load pipeline first waits for the prefetch phase to settle. The
   * prefetch has already downloaded the script and written its locator cache,
   * so the subsequent resolution marks the locator as cached (`fetch: false`)
   * and the native side executes the downloaded file instead of fetching it
   * again.
   *
   * The entry is released from {@link scriptsPromises} once the whole pipeline
   * settles (including failure), but only if it still owns the table slot -
   * an invalidation or a newer attempt may have replaced it in the meantime.
   * The invalidation generation itself is intentionally left untouched here.
   */
  private createLoadEntry(
    options: LoadScriptOptions,
    waitForPrefetch?: ScriptPromiseEntry
  ): ScriptPromiseEntry {
    const uniqueId = Script.getScriptUniqueId(options.scriptId, options.caller);
    const generation = this.cacheGenerations[uniqueId] ?? 0;
    let entry: ScriptPromiseEntry;

    const loadProcess = async (): Promise<void> => {
      try {
        if (waitForPrefetch) {
          // A rejected prefetch propagates here: the handoff fails and the
          // entry is released by the finally below so a later call retries.
          await waitForPrefetch;
        }

        let loadOptions: LoadScriptOptions = options;
        let loaded = false;
        let script = await this.resolveScript(
          loadOptions.scriptId,
          loadOptions.caller,
          loadOptions.webpackContext,
          loadOptions.referenceUrl
        );

        try {
          if (this.hookMap.beforeLoad.isUsed()) {
            ({ options: loadOptions, script } =
              await this.hookMap.beforeLoad.promise({
                options: loadOptions,
                script,
              }));
          }

          this.emit('loading', script.toObject());

          if (this.hookMap.load.isUsed()) {
            loaded = await this.hookMap.load.promise({
              options: loadOptions,
              script,
              loadScript: async (
                scriptId = loadOptions.scriptId,
                locator = script.locator
              ) => {
                await this.loadScriptWithRetry(scriptId, locator);
              },
            });
          } else {
            await this.loadScriptWithRetry(
              loadOptions.scriptId,
              script.locator
            );
            loaded = true;
          }

          if (this.hookMap.afterLoad.isUsed()) {
            ({ options: loadOptions, script } =
              await this.hookMap.afterLoad.promise({
                options: loadOptions,
                script,
              }));
          }

          this.emit('loaded', script.toObject());
          await this.updateCache(script, generation);
        } catch (error) {
          const { code } = error as Error & { code: string };
          loaded = await this.hookMap.errorLoad.promise({
            options: loadOptions,
            error: error as Error,
          });
          if (!loaded) {
            this.handleError(
              error,
              '[ScriptManager] Failed to load script:',
              code ? `[${code}]` : '',
              script.toObject()
            );
          }
        }
      } finally {
        // Release the entry on both success and failure, but never remove a
        // newer entry that took over the slot (e.g. after invalidation).
        if (this.scriptsPromises[uniqueId] === entry) {
          delete this.scriptsPromises[uniqueId];
        }
      }
    };

    entry = loadProcess() as ScriptPromiseEntry;
    entry.isPrefetch = false;
    this.scriptsPromises[uniqueId] = entry;
    return entry;
  }

  /**
   * Loads a script with retry logic.
   *
   * This function attempts to load a script using the nativeScriptManager.
   * If the initial attempt fails, it retries the specified number of times
   * with an optional delay between retries.
   *
   * @param {string} scriptId - The ID of the script to load.
   * @param {NormalizedScriptLocator} locator - An NormalizedScriptLocator containing retry configuration.
   * @param {number} [locator.retry=0] - The number of retry attempts.
   * @param {number} [locator.retryDelay=0] - The delay in milliseconds between retries.
   * @throws {Error} Throws an error if all retry attempts fail.
   */
  protected async loadScriptWithRetry(
    scriptId: string,
    locator: NormalizedScriptLocator & { retryDelay?: number; retry?: number }
  ) {
    const { retry = 0, retryDelay = 0 } = locator;
    let attempts = retry + 1; // Include the initial attempt

    while (attempts > 0) {
      try {
        await this.nativeScriptManager.loadScript(scriptId, locator);
        return; // Successfully loaded the script, exit the loop
      } catch (error) {
        attempts--;
        const { code } = error as Error & { code: string };
        if (attempts > 0 && LOADING_ERROR_CODES.includes(code)) {
          if (retryDelay > 0) {
            await new Promise((resolve) => setTimeout(resolve, retryDelay));
          }
        } else {
          throw error; // No more retries, throw the error
        }
      }
    }
  }

  /**
   * Resolves given script's location and downloads it without executing.
   * This function can be awaited to detect if the script was downloaded and for error handling.
   *
   * Use `ScriptManager.shared.on('prefetching', (script) => { })` to listen for when
   * the script's prefetch beings.
   *
   * @param scriptId Id of the script to prefetch.
   * @param caller Name of the calling script - it can be for example: name of the bundle, chunk or container.
   */
  async prefetchScript(
    scriptId: string,
    caller?: string,
    webpackContext = getWebpackContext(),
    referenceUrl?: string
  ) {
    const uniqueId = Script.getScriptUniqueId(scriptId, caller);
    if (this.scriptsPromises[uniqueId]) {
      return this.scriptsPromises[uniqueId];
    }

    const generation = this.cacheGenerations[uniqueId] ?? 0;
    let entry: ScriptPromiseEntry;

    const prefetchProcess = async (): Promise<void> => {
      try {
        const script = await this.resolveScript(
          scriptId,
          caller,
          webpackContext,
          referenceUrl
        );

        try {
          this.emit('prefetching', script.toObject());
          await this.nativeScriptManager.prefetchScript(
            scriptId,
            script.locator
          );
          await this.updateCache(script, generation);
        } catch (error) {
          const { code } = error as Error & { code: string };
          this.handleError(
            error,
            '[ScriptManager] Failed to prefetch script:',
            code ? `[${code}]` : '',
            script.toObject()
          );
        }
      } finally {
        // Release the entry on success and failure. If a loadScript took the
        // entry over via handoff, the slot now points at the load entry and
        // must not be deleted here.
        if (this.scriptsPromises[uniqueId] === entry) {
          delete this.scriptsPromises[uniqueId];
        }
      }
    };

    entry = prefetchProcess() as ScriptPromiseEntry;
    entry.isPrefetch = true;
    this.scriptsPromises[uniqueId] = entry;
    return entry;
  }

  /**
   * Clears the cache (if configured in {@link ScriptManager.setStorage}) and removes downloaded
   * files for given scripts from the filesystem. This function can be awaited to detect if the
   * scripts were invalidated and for error handling.
   *
   * Use `ScriptManager.shared.on('invalidated', (scriptIds) => { })` to listen for when
   * the invalidation completes.
   *
   * The ids are matched against the cache and in-flight tables by `uniqueId`:
   * a bare script id (`'miniApp'`) also hits caller-prefixed keys such as
   * `'main_miniApp'`. Each hit stamps a new invalidation generation, so cache
   * writes from attempts already in flight are discarded.
   *
   * @param scriptIds Array of script ids to clear from cache and remove from filesystem.
   * @returns Array of script ids that were invalidated.
   */
  async invalidateScripts(scriptIds: string[] = []) {
    try {
      await this.initCache();

      // The event/return payload keeps the requested ids (or all cached
      // uniqueIds when nothing was passed) for backwards compatibility.
      const ids = scriptIds.length ? scriptIds : Object.keys(this.cache);

      // Tables are keyed by uniqueId (`<caller>_<scriptId>`), whereas callers
      // pass bare script ids. Resolve every requested id to the uniqueId
      // entries it actually hits and invalidate those.
      const uniqueIds = scriptIds.length
        ? this.resolveInvalidatedUniqueIds(scriptIds)
        : Array.from(
            new Set([
              ...Object.keys(this.cache),
              ...Object.keys(this.scriptsPromises),
            ])
          );

      uniqueIds.forEach((uniqueId) => {
        // Stamp a new generation: in-flight attempts that captured the older
        // generation drop their updateCache/saveCache writes.
        this.cacheGenerations[uniqueId] =
          (this.cacheGenerations[uniqueId] ?? 0) + 1;
        delete this.cache[uniqueId];
        delete this.scriptsPromises[uniqueId];
      });

      await this.saveCache();
      await this.nativeScriptManager.invalidateScripts(scriptIds);

      this.emit('invalidated', ids);
      return ids;
    } catch (error) {
      const { code } = error as Error & { code: string };
      this.handleError(
        error,
        '[ScriptManager] Failed to invalidate scripts:',
        code ? `[${code}]` : ''
      );
    }
  }

  /**
   * Evaluates a script synchronously.
   *
   * This function sends the script source and its URL to the native script manager for evaluation.
   * It is functionally identical to `globalEvalWithSourceUrl`.
   *
   * @param scriptSource The source code of the script to evaluate.
   * @param scriptSourceUrl The URL of the script source, used for debugging purposes.
   */
  unstable_evaluateScript(scriptSource: string, scriptSourceUrl: string) {
    this.nativeScriptManager.unstable_evaluateScript(
      scriptSource,
      scriptSourceUrl
    );
  }
}
