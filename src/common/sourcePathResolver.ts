/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { ISourceMapMetadata, ISourceMapSources } from './sourceMaps/sourceMap';

/**
 * Request to resolve a URL to an absolute path.
 */
export interface IUrlResolution {
  /**
   * URL being resolved.
   */
  url: string;

  /**
   * The sourcemap the URL is being resolved from, if any.
   */
  map?: Pick<ISourceMapSources, 'metadata' | 'sourceRoot'>;
}

export const ISourcePathResolver = Symbol('ISourcePathResolver');

/**
 * Maps between URLs (used in CDP) and paths (used in DAP).
 */
export interface ISourcePathResolver {
  /**
   * String that identifies the configuration of the resolver. Resolvers with
   * equal fingerprints resolve sourcemap sources identically. Undefined if
   * the resolver can't make that guarantee.
   */
  readonly resolutionFingerprint?: string;

  /**
   * Rebases a remote path to a local one using the remote and local roots.
   * The path should should given as a filesystem path, not a URI.
   */
  rebaseRemoteToLocal(remotePath: string): string;
  /**
   * Rebases a local path to a remote one using the remote and local roots.
   * The path should should given as a filesystem path, not a URI.
   */
  rebaseLocalToRemote(localPath: string): string;

  /**
   * Returns whether the source map should be used to resolve a local path,
   * following the `resolveSourceMapPaths`
   */
  shouldResolveSourceMap(map: ISourceMapMetadata): boolean;

  /**
   * Attempts to convert a URL received from CDP to a local file path.
   */
  urlToAbsolutePath(request: IUrlResolution): Promise<string | undefined>;

  /**
   * Attempts to convert an absolute path on disk to a URL for CDP.
   */
  absolutePathToUrlRegexp(absolutePath: string): Promise<string | undefined> | string | undefined;
}

// Script tags in html have line/column numbers offset relative to the actual script start.
export type InlineScriptOffset = { lineOffset: number; columnOffset: number };
