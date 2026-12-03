/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { basename } from 'path';
import { FileGlobList } from '../fileGlobList';
import { absolutePathToFileUrl, completeUrl, isDataUri } from '../urlUtils';
import { CacheTree } from './cacheTree';
import { skimCompiledFileInWorker } from './fsWorkerPool';
import { ISkimmedSourceMap } from './sourceMapSkim';
import { IGlobCached } from './turboGlobStream';

/**
 * A copy of vscode.RelativePattern, but we can't to import 'vscode' here.
 */
export interface IRelativePattern {
  base: string;
  pattern: string;
}

export const ISearchStrategy = Symbol('ISearchStrategy');

// todo@connor4312: fallback search strategy during turbo mode's beta
export const ISearchStrategyFallback = Symbol('ISearchStrategyFallback');

/**
 * Persistent cache of search state, keyed by an opaque glob key.
 */
export interface ISearchStateCache<T> {
  /** Loads the previously stored state for the key, if any. */
  load(key: string): Promise<CacheTree<IGlobCached<T>> | undefined>;
  /** Stores the state for the key. Only called when the state changed. */
  store(key: string, state: CacheTree<IGlobCached<T>>): void;
}

export interface ISourcemapStreamOptions<T, R> {
  /** List of files to find. */
  files: FileGlobList;
  /** First search for processing source map data from disk. */
  processMap: (child: DiscoveredSourceMap) => T | Promise<T>;
  /** Second step to handle a processed map. `data` may have been read from cache. */
  onProcessedMap: (data: T, file: { compiledPath: string; cacheKey: number }) => R | Promise<R>;
  /**
   * Optionally filter for processed files. Only files matching this pattern
   * will have the mtime checked, and _may_ result in onProcessedMap calls.
   */
  filter?: (path: string, child?: T) => boolean;
  /** State cache. Passing it may speed things up. */
  cache?: ISearchStateCache<T | undefined>;
}

export interface ISearchStrategy {
  /**
   * Recursively finds all children matching the outFiles. Calls `processMap`
   * when it encounters new files, then `onProcessedMap` with the result of
   * doing so. `onProcessedMap` may be called with previously-cached data.
   *
   * Uses the `cache` to make subsequent searches faster.
   */
  streamChildrenWithSourcemaps<T, R>(
    opts: ISourcemapStreamOptions<T, R>,
  ): Promise<R[]>;

  /**
   * Recursively finds all children, calling `onChild` when children are found
   * and returning promise that resolves once all children have been discovered.
   */
  streamAllChildren<T>(
    files: FileGlobList,
    onChild: (child: string) => T | Promise<T>,
  ): Promise<T[]>;
}

/**
 * A sourcemap discovered for a compiled file on disk.
 */
export type DiscoveredSourceMap =
  & {
    /** Absolute path of the compiled file. */
    compiledPath: string;
    /** mtime of the compiled file. */
    cacheKey: number;
  }
  & (
    | {
      inline: false;
      /** file:// URL of the sourcemap. */
      sourceMapUrl: string;
    }
    | {
      inline: true;
      /** Skimmed inline map, or undefined if it needs a full parse. */
      skimmed: ISkimmedSourceMap | undefined;
      /** Reads the full data URI of the map. */
      readUrl(): Promise<string | undefined>;
    }
  );

/**
 * Finds the sourcemap for a compiled file on disk. Inline sourcemaps are
 * skimmed as they're read, without loading the whole file into memory.
 * @param compiledPath -- Absolute path of the .js file on disk
 */
export const discoverSourceMap = async (
  compiledPath: string,
  metadata: { siblings: readonly string[]; mtime: number },
): Promise<DiscoveredSourceMap | undefined> => {
  let sourceMapUrl: string | undefined;
  const maybeSibling = `${basename(compiledPath)}.map`;
  if (metadata.siblings.includes(maybeSibling)) {
    sourceMapUrl = maybeSibling;
  } else {
    const found = await skimCompiledFileInWorker(compiledPath, metadata.mtime);
    if (!found) {
      return;
    }

    if (found.inline) {
      return { compiledPath, cacheKey: metadata.mtime, ...found };
    }

    sourceMapUrl = found.url;
  }

  if (isDataUri(sourceMapUrl)) {
    return; // unreachable in practice, data URIs are always 'inline'
  }

  sourceMapUrl = completeUrl(absolutePathToFileUrl(compiledPath), sourceMapUrl);
  if (!sourceMapUrl?.startsWith('file://')) {
    return;
  }

  return { compiledPath, cacheKey: metadata.mtime, inline: false, sourceMapUrl };
};
