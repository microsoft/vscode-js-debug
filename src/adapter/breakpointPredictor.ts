/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { promises as fs } from 'fs';
import { inject, injectable } from 'inversify';
import { basename } from 'path';
import { Event } from 'vscode';
import { EventEmitter } from '../common/events';
import { OutFiles } from '../common/fileGlobList';
import { ILogger, LogTag } from '../common/logging';
import { inlineSourceMapUrl, ISourceMapSources } from '../common/sourceMaps/sourceMap';
import { ISourceMapFactory } from '../common/sourceMaps/sourceMapFactory';
import {
  DiscoveredSourceMap,
  discoverSourceMap,
  ISearchStateCache,
  ISearchStrategy,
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
import {
  DiscoveredMetadata,
  IIndexRequest,
  ISourceMappingProvider,
  SourceMappingIndex,
  SourceMappingIndexes,
} from './sourceMappingIndex';

export interface IWorkspaceLocation {
  absolutePath: string;
  lineNumber: number; // 1-based
  columnNumber: number; // 1-based
}

export type { DiscoveredMetadata } from './sourceMappingIndex';

const longPredictionWarning = 10 * 1000;

@injectable()
export abstract class BreakpointSearch implements ISourceMappingProvider {
  constructor(
    @inject(OutFiles) private readonly outFiles: OutFiles,
    @inject(ISearchStrategy) private readonly repo: ISearchStrategy,
    @inject(ILogger) protected readonly logger: ILogger,
    @inject(ISourceMapFactory) private readonly sourceMapFactory: ISourceMapFactory,
    @inject(ISourcePathResolver) private readonly sourcePathResolver:
      | ISourcePathResolver
      | undefined,
    @inject(BreakpointPredictorCachedState) private readonly state: BreakpointPredictorCachedState,
    @inject(SourceMappingIndexes) protected readonly indexes: SourceMappingIndexes,
  ) {}

  /**
   * Gets compiled files that map to the sources. See {@link IIndexRequest}
   * for waitRecentChanges.
   */
  public abstract getMetadataForPaths(
    sourcePaths: readonly string[],
    awaitRecentChanges?: boolean,
  ): Promise<(ReadonlySet<DiscoveredMetadata> | undefined)[]>;

  /** @inheritdoc */
  public get mappingGlobs() {
    return [...this.outFiles.explode()];
  }

  /**
   * Key identifying everything that affects the mapping, used to share it.
   * Undefined if the mapping can't be shared, because the resolver can't say
   * which other resolvers would resolve paths the same way.
   */
  protected get mappingKey() {
    if (this._mappingKey === null) {
      const fingerprint = this.sourcePathResolver
        ? this.sourcePathResolver.resolutionFingerprint
        : '';
      this._mappingKey = fingerprint === undefined
        ? undefined
        : JSON.stringify([this.state.location, this.mappingGlobs, fingerprint]);
    }

    return this._mappingKey;
  }

  private _mappingKey: string | undefined | null = null;

  /** @inheritdoc */
  public createIndex(): Promise<SourceMappingIndex> {
    return logPerf(this.logger, 'BreakpointsPredictor.createInitialMapping', async () => {
      const index = new SourceMappingIndex();
      if (this.outFiles.empty) {
        return index;
      }

      try {
        await this.repo.streamChildrenWithSourcemaps<ICompiledFileInfo, void>({
          files: this.outFiles,
          processMap: discovered => this.readSourceMap(discovered),
          onProcessedMap: (info, file) => index.set(file.compiledPath, file.cacheKey, info),
          cache: this.cache,
        });
      } catch (error) {
        this.logger.warn(LogTag.RuntimeException, 'Error reading sourcemaps from disk', { error });
      }

      return index;
    });
  }

  /** @inheritdoc */
  public async readCompiledFile(path: string, mtime: number) {
    const mapName = `${basename(path)}.map`;
    const siblings = await fs.access(`${path}.map`).then(() => [mapName], () => []);
    const discovered = await discoverSourceMap(path, { siblings, mtime });
    return discovered && this.readSourceMap(discovered);
  }

  private async readSourceMap(discovered: DiscoveredSourceMap): Promise<ICompiledFileInfo> {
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

/**
 * Searches all outFiles, and answers queries from the resulting index. The
 * index is shared with other sessions, and kept up to date as files change
 * where possible.
 */
@injectable()
export class GlobalBreakpointSearch extends BreakpointSearch {
  /** Index for this search to use, if it can't get a live one. */
  private pinned?: Promise<SourceMappingIndex>;

  /**
   * @inheritdoc
   */
  public override async getMetadataForPaths(
    sourcePaths: readonly string[],
    awaitRecentChanges = false,
  ) {
    const index = await (this.pinned ?? this.getIndex({ sourcePaths, awaitRecentChanges }));
    // copy, since live indexes are updated as files change
    return sourcePaths.map(p => {
      const found = index.get(p);
      return found && new Set(found);
    });
  }

  private async getIndex(request: IIndexRequest) {
    const key = this.mappingKey;
    if (key === undefined) {
      this.pinned = this.createIndex();
      return this.pinned;
    }

    const { index, live } = await this.indexes.get(key, this, request);
    if (!live) {
      this.pinned ??= Promise.resolve(index);
    }

    return index;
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

    const topLevel = await this.getMetadataForPaths([params.source.path], true).then(m => m[0]);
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

  private async getMetadataForPaths(sourcePaths: readonly string[], awaitRecentChanges = false) {
    const warnLongRuntime = setTimeout(() => {
      this.longParseEmitter.fire();
      this.logger.warn(LogTag.RuntimeSourceMap, 'Long breakpoint predictor runtime', {
        longPredictionWarning,
        patterns: [...this.outFiles.explode()].join(', '),
      });
    }, longPredictionWarning);

    const result = await this.bpSearch.getMetadataForPaths(sourcePaths, awaitRecentChanges);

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
