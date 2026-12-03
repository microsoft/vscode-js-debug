/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { inject, injectable } from 'inversify';
import { Event } from 'vscode';
import { EventEmitter } from '../common/events';
import { OutFiles } from '../common/fileGlobList';
import { ILogger, LogTag } from '../common/logging';
import { fixDriveLetterAndSlashes } from '../common/pathUtils';
import {
  inlineSourceMapUrl,
  ISourceMapMetadata,
  ISourceMapSources,
} from '../common/sourceMaps/sourceMap';
import { ISourceMapFactory } from '../common/sourceMaps/sourceMapFactory';
import {
  DiscoveredSourceMap,
  ISearchStateCache,
  ISearchStrategy,
  ISourcemapStreamOptions,
} from '../common/sourceMaps/sourceMapRepository';
import { readSourceMappingUrl } from '../common/sourceMaps/sourceMapSkim';
import { ISourcePathResolver } from '../common/sourcePathResolver';
import { getOptimalCompiledPosition } from '../common/sourceUtils';
import * as urlUtils from '../common/urlUtils';
import Dap from '../dap/api';
import { logPerf } from '../telemetry/performance';
import {
  BreakpointPredictorCachedState,
  ICompiledFileInfo,
  IDiscoveredSource,
} from './breakpointPredictorCache';

export interface IWorkspaceLocation {
  absolutePath: string;
  lineNumber: number; // 1-based
  columnNumber: number; // 1-based
}

export type DiscoveredMetadata = Omit<ISourceMapMetadata, 'sourceMapUrl'> & {
  /** Sourcemap URL, or undefined if it's inline in the compiled file. */
  sourceMapUrl: string | undefined;
  sourceUrl: string;
  resolvedPath: string;
};
type MetadataMap = Map<string, Set<DiscoveredMetadata>>;

const longPredictionWarning = 10 * 1000;

/**
 * In-flight mappings, keyed by everything that affects their result. This
 * lets concurrently started sessions with the same configuration, such as
 * those in a compound launch config, share work.
 */
const inFlightMappings = new Map<string, Promise<MetadataMap>>();

@injectable()
export abstract class BreakpointSearch {
  constructor(
    @inject(OutFiles) private readonly outFiles: OutFiles,
    @inject(ISearchStrategy) private readonly repo: ISearchStrategy,
    @inject(ILogger) protected readonly logger: ILogger,
    @inject(ISourceMapFactory) private readonly sourceMapFactory: ISourceMapFactory,
    @inject(ISourcePathResolver) private readonly sourcePathResolver:
      | ISourcePathResolver
      | undefined,
    @inject(BreakpointPredictorCachedState) private readonly state: BreakpointPredictorCachedState,
  ) {}

  public abstract getMetadataForPaths(
    sourcePaths: readonly string[],
  ): Promise<(Set<DiscoveredMetadata> | undefined)[]>;

  protected async createMapping(
    opts?: Partial<ISourcemapStreamOptions<ICompiledFileInfo, void>>,
  ): Promise<MetadataMap> {
    if (this.outFiles.empty) {
      return new Map();
    }

    const sourcePathToCompiled: MetadataMap = urlUtils.caseNormalizedMap();

    try {
      await this.repo.streamChildrenWithSourcemaps<ICompiledFileInfo, void>({
        files: this.outFiles,
        processMap: async discovered => {
          const map = await this.loadSources(discovered);
          const sources: IDiscoveredSource[] = [];
          for (const url of map?.sources ?? []) {
            if (url === null) {
              continue;
            }

            const resolvedPath = this.sourcePathResolver
              ? await this.sourcePathResolver.urlToAbsolutePath({ url, map })
              : urlUtils.fileUrlToAbsolutePath(url);

            if (resolvedPath) {
              sources.push({ url, resolvedPath });
            }
          }

          return {
            sourceMapUrl: discovered.inline ? undefined : discovered.sourceMapUrl,
            sources,
          };
        },
        onProcessedMap: (info, file) => {
          const compiledPath = fixDriveLetterAndSlashes(file.compiledPath);
          for (const source of info.sources) {
            let set = sourcePathToCompiled.get(source.resolvedPath);
            if (!set) {
              set = new Set();
              sourcePathToCompiled.set(source.resolvedPath, set);
            }

            set.add({
              compiledPath,
              cacheKey: file.cacheKey,
              sourceMapUrl: info.sourceMapUrl,
              sourceUrl: source.url,
              resolvedPath: source.resolvedPath,
            });
          }
        },
        cache: this.cache,
        ...opts,
      });
    } catch (error) {
      this.logger.warn(LogTag.RuntimeException, 'Error reading sourcemaps from disk', { error });
    }

    return sourcePathToCompiled;
  }

  /**
   * Creates a mapping of all outFiles, sharing in-flight work with other
   * sessions where possible.
   */
  protected createSharedMapping(): Promise<MetadataMap> {
    const fingerprint = this.sourcePathResolver
      ? this.sourcePathResolver.resolutionFingerprint
      : '';
    if (fingerprint === undefined) {
      return this.createMapping();
    }

    const key = JSON.stringify([this.state.location, [...this.outFiles.explode()], fingerprint]);
    let mapping = inFlightMappings.get(key);
    if (!mapping) {
      mapping = this.createMapping();
      inFlightMappings.set(key, mapping);
      const remove = () => inFlightMappings.delete(key);
      mapping.then(remove, remove);
    }

    return mapping;
  }

  /**
   * Cache for the search. Resolved paths depend on the source path resolver,
   * so its configuration is part of the cache key.
   */
  private get cache(): ISearchStateCache<ICompiledFileInfo | undefined> {
    const prefix = this.sourcePathResolver?.resolutionFingerprint ?? '';
    return {
      load: key => this.state.load(prefix + key),
      store: (key, state) => this.state.store(prefix + key, state),
    };
  }

  private async loadSources(
    discovered: DiscoveredSourceMap,
  ): Promise<ISourceMapSources | undefined> {
    const { compiledPath, cacheKey } = discovered;
    if (!discovered.inline) {
      return this.sourceMapFactory.loadSources({
        compiledPath,
        cacheKey,
        sourceMapUrl: discovered.sourceMapUrl,
      });
    }

    const metadata = { compiledPath, cacheKey, sourceMapUrl: inlineSourceMapUrl };
    if (discovered.skimmed) {
      return { metadata, ...discovered.skimmed };
    }

    // an inline map we couldn't skim, do a full parse
    const sourceMapUrl = await discovered.readUrl();
    if (!sourceMapUrl) {
      return undefined;
    }
    const { sources, sourceRoot } = await this.sourceMapFactory.loadSources({
      ...metadata,
      sourceMapUrl,
    });
    return { metadata, sources, sourceRoot };
  }
}

@injectable()
export class GlobalBreakpointSearch extends BreakpointSearch {
  private sourcePathToCompiled?: Promise<MetadataMap>;

  /**
   * @inheritdoc
   */
  public override async getMetadataForPaths(sourcePaths: readonly string[]) {
    if (!this.sourcePathToCompiled) {
      this.sourcePathToCompiled = this.createInitialMapping();
    }

    const sourcePathToCompiled = await this.sourcePathToCompiled;
    return sourcePaths.map(p => sourcePathToCompiled.get(p));
  }

  private async createInitialMapping(): Promise<MetadataMap> {
    return logPerf(
      this.logger,
      `BreakpointsPredictor.createInitialMapping`,
      () => this.createSharedMapping(),
    );
  }
}

/**
 * Breakpoint search that only
 */
@injectable()
export class TargetedBreakpointSearch extends BreakpointSearch {
  private readonly sourcePathToCompiled = new Map<string, Promise<MetadataMap>>();

  /**
   * @inheritdoc
   */
  public override async getMetadataForPaths(sourcePaths: readonly string[]) {
    const existing = sourcePaths.map(sp => this.sourcePathToCompiled.get(sp));
    const toFind = sourcePaths.map((_, i) => i).filter(i => !existing[i]);

    // if some paths have not been found yet, do one operation to find all of them
    if (toFind.length) {
      const spSet = new Set(toFind.map(i => fixDriveLetterAndSlashes(sourcePaths[i])));
      const entry = this.createMapping({
        filter: (_, meta) => !meta || meta.sources.some(s => spSet.has(s.resolvedPath)),
      });
      for (const i of toFind) {
        this.sourcePathToCompiled.set(sourcePaths[i], entry);
        existing[i] = entry;
      }
    }

    const r = await Promise.all(
      existing.map(async (entry, i) => {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        const map: MetadataMap = await entry!;
        return map.get(sourcePaths[i]);
      }),
    );

    return r;
  }
}

export const IBreakpointsPredictor = Symbol('IBreakpointsPredictor');

/**
 * Determines ahead of time where to set breakpoints in the target files
 * by looking at source maps on disk.
 */
export interface IBreakpointsPredictor {
  /**
   * Event emitted if a performance issue is detected parsing outFiles.
   */
  onLongParse: Event<void>;

  /**
   * Gets prediction data for the given source file path, if it exists.
   */
  getPredictionForSource(sourceFile: string): Promise<ReadonlySet<DiscoveredMetadata> | undefined>;

  /**
   * Returns a promise that resolves when breakpoints for the given location
   * are predicted.
   */
  predictBreakpoints(params: Dap.SetBreakpointsParams): Promise<void>;

  /**
   * Returns predicted breakpoint locations for the provided source.
   */
  predictedResolvedLocations(location: IWorkspaceLocation): IWorkspaceLocation[];
}

@injectable()
export class BreakpointsPredictor implements IBreakpointsPredictor {
  private readonly predictedLocations = new Map<string, IWorkspaceLocation[]>();
  private readonly pendingPredictions = new Map<string, Promise<void>>();
  private readonly longParseEmitter = new EventEmitter<void>();

  /**
   * If set, when asked for breakpoints for a path, the breakpoint predictor
   * will not re-scan all files, but only look at new files or files where
   * it's known a given source correlated to.
   */
  public targetedMode = false;

  /**
   * Event that fires if it takes a long time to predict sourcemaps.
   */
  public readonly onLongParse = this.longParseEmitter.event;

  constructor(
    @inject(BreakpointSearch) private readonly bpSearch: BreakpointSearch,
    @inject(OutFiles) private readonly outFiles: OutFiles,
    @inject(ILogger) private readonly logger: ILogger,
    @inject(ISourceMapFactory) private readonly sourceMapFactory: ISourceMapFactory,
  ) {}
  /**
   * Returns a promise that resolves when breakpoints for the given location
   * are predicted.
   */
  public async predictBreakpoints(params: Dap.SetBreakpointsParams): Promise<void> {
    if (!params.source.path || !params.breakpoints?.length) {
      return;
    }

    const topLevel = await this.getMetadataForPaths([params.source.path]).then(m => m[0]);
    if (!topLevel) {
      return;
    }

    const addSourceMapLocations = async (
      line: number,
      col: number,
      metadata: DiscoveredMetadata,
    ): Promise<IWorkspaceLocation[]> => {
      const sourceMapUrl = metadata.sourceMapUrl
        ?? await readSourceMappingUrl(metadata.compiledPath);

      if (!sourceMapUrl) {
        return [];
      }

      const map = await this.sourceMapFactory.load({ ...metadata, sourceMapUrl });
      const entry = this.sourceMapFactory.guardSourceMapFn(
        map,
        () =>
          getOptimalCompiledPosition(
            metadata.sourceUrl,
            {
              lineNumber: line,
              columnNumber: col || 1,
            },
            map,
          ),
        () => null,
      );

      if (!entry || entry.line === null) {
        return [];
      }

      const nested = await this.getMetadataForPaths([metadata.compiledPath]).then(m => m[0]);
      if (nested) {
        const n = await Promise.all(
          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
          [...nested].map(n => addSourceMapLocations(entry.line!, entry.column!, n)),
        );
        return n.flat();
      }

      return [
        {
          absolutePath: metadata.compiledPath,
          lineNumber: entry.line || 1,
          columnNumber: entry.column ? entry.column + 1 : 1,
        },
      ];
    };

    await Promise.all(params.breakpoints.map(b => {
      const key = `${params.source.path}:${b.line}:${b.column || 1}`;
      let pending = this.pendingPredictions.get(key);
      if (!pending) {
        const locations: IWorkspaceLocation[] = [];
        this.predictedLocations.set(key, locations);
        pending = Promise.all(
          [...topLevel].map(metadata => addSourceMapLocations(b.line, b.column || 0, metadata)),
        ).then(found => {
          locations.push(...found.flat());
        });
        this.pendingPredictions.set(key, pending);
      }

      // Wait for predictions started by earlier callers too, so that callers
      // don't set breakpoints before their locations are known.
      return pending;
    }));
  }

  /**
   * @inheritdoc
   */
  public async getPredictionForSource(sourcePath: string) {
    return this.getMetadataForPaths([sourcePath]).then(m => m[0]);
  }

  private async getMetadataForPaths(sourcePaths: readonly string[]) {
    const warnLongRuntime = setTimeout(() => {
      this.longParseEmitter.fire();
      this.logger.warn(LogTag.RuntimeSourceMap, 'Long breakpoint predictor runtime', {
        longPredictionWarning,
        patterns: [...this.outFiles.explode()].join(', '),
      });
    }, longPredictionWarning);

    const result = await this.bpSearch.getMetadataForPaths(sourcePaths);

    clearTimeout(warnLongRuntime);

    return result;
  }

  /**
   * Returns predicted breakpoint locations for the provided source.
   */
  public predictedResolvedLocations(location: IWorkspaceLocation): IWorkspaceLocation[] {
    const key = `${location.absolutePath}:${location.lineNumber}:${location.columnNumber || 1}`;
    return this.predictedLocations.get(key) ?? [];
  }
}
