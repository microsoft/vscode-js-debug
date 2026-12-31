/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { inject, injectable } from 'inversify';
import * as path from 'path';
import { URL } from 'url';
import { IVueFileMapper, VueHandling } from '../../adapter/vueFileMapper';
import { IFsUtils } from '../../common/fsUtils';
import { ILogger } from '../../common/logging';
import {
  fixDriveLetterAndSlashes,
  isSubpathOrEqualTo,
  properRelative,
  properResolve,
} from '../../common/pathUtils';
import {
  defaultPathMappingResolver,
  getComputedSourceRoot,
  getFullSourceEntry,
  pathMappingWildcardIndex,
} from '../../common/sourceMaps/sourceMapResolutionUtils';
import { IUrlResolution } from '../../common/sourcePathResolver';
import * as utils from '../../common/urlUtils';
import { urlToRegex } from '../../common/urlUtils';
import { PathMapping } from '../../configuration';
import { ISourcePathResolverOptions, SourcePathResolverBase } from '../sourcePathResolver';
import { extensionOriginRegexSource } from './extensionId';

export interface IOptions extends ISourcePathResolverOptions {
  baseUrl?: string;
  pathMapping: PathMapping;
  clientID: string | undefined;
  remoteFilePrefix: string | undefined;
  /** Absolute path of the unpacked browser extension under debug. */
  extensionPath?: string;
}

const enum Suffix {
  Html = '.html',
  Index = 'index.html',
}

const wildcardHostname = 'https?:\\/\\/[^\\/]+\\/';

@injectable()
export class BrowserSourcePathResolver extends SourcePathResolverBase<IOptions> {
  constructor(
    @inject(IVueFileMapper) private readonly vueMapper: IVueFileMapper,
    @inject(IFsUtils) private readonly fsUtils: IFsUtils,
    options: IOptions,
    logger: ILogger,
  ) {
    super(options, logger);
  }

  /**
   * Resolution also depends on the configuration of the Vue file mapper.
   * @override
   */
  public override get resolutionFingerprint(): string | undefined {
    return `${super.resolutionFingerprint}:${this.vueMapper.configFingerprint}`;
  }

  /**
   * ID of the extension under debug, once known. Kept out of the options so
   * that learning it doesn't change the resolution fingerprint mid-session.
   */
  private extensionId?: string;

  /** Pins the extension ID so resolution only accepts that exact origin. */
  public pinExtensionId(id: string) {
    this.extensionId = id;
  }

  /** @override */
  private absolutePathToUrlPath(
    absolutePath: string,
  ): { url: string; needsWildcard: boolean; segmentMarker?: string } {
    absolutePath = path.normalize(absolutePath);
    const { baseUrl, pathMapping } = this.options;
    const defaultMapping = ['/', pathMapping['/']] as const;
    const bestMatch = Object.entries(pathMapping)
      .sort(
        ([p1, directoryA], [p2, directoryB]) =>
          directoryB.length - directoryA.length || p2.length - p1.length,
      )
      .find(([, directory]) => isSubpathOrEqualTo(directory, absolutePath)) || defaultMapping;
    if (!bestMatch) {
      return { url: utils.absolutePathToFileUrl(absolutePath), needsWildcard: false };
    }

    if (baseUrl && utils.isFileUrl(baseUrl)) {
      return {
        url: utils.absolutePathToFileUrlWithDetection(absolutePath),
        needsWildcard: false,
      };
    }

    let urlPath = utils.platformPathToUrlPath(path.relative(bestMatch[1], absolutePath));
    let urlPrefix = bestMatch[0].replace(/\/$|^\//g, '');
    let segmentMarker: string | undefined;
    const wildcard = pathMappingWildcardIndex(urlPrefix);
    if (wildcard >= 0) {
      // Digits survive URL decoding, regex escaping and case folding, so use an
      // unused run of them as a placeholder for the segment in absolutePathToUrlRegexp.
      segmentMarker = '0000000000';
      while (`${baseUrl}${urlPrefix}${urlPath}`.includes(segmentMarker)) {
        segmentMarker += '7';
      }
      const segments = urlPrefix.split('/');
      segments[wildcard] = segmentMarker;
      urlPrefix = segments.join('/');
    }
    if (urlPrefix) {
      urlPath = urlPrefix + '/' + urlPath;
    }

    if (!baseUrl && !utils.isValidUrl(urlPath)) {
      return { url: urlPath, needsWildcard: true, segmentMarker };
    }

    return {
      url: utils.completeUrlEscapingRoot(baseUrl, urlPath),
      needsWildcard: false,
      segmentMarker,
    };
  }

  public async urlToAbsolutePath({ url, map }: IUrlResolution): Promise<string | undefined> {
    const queryCharacter = url.indexOf('?');

    // Workaround for vue, see https://github.com/microsoft/vscode-js-debug/issues/239
    if (queryCharacter !== -1 && url.slice(queryCharacter - 4, queryCharacter) !== '.vue') {
      url = url.slice(0, queryCharacter);
    }

    return map ? this.sourceMapSourceToAbsolute(url, map) : this.simpleUrlToAbsolute(url);
  }

  private async simpleUrlToAbsolute(url: string) {
    // Simple eval'd code will never have a valid path
    if (!url) {
      return;
    }

    // It's possible the source might be using the `sourceURL`, so apply
    // any source map overrides now (fixes vscode#204784) and before file
    // URIs (vscode-dwarf-debugging-ext#7)
    url = this.sourceMapOverrides.apply(url);

    // Map chrome-extension://<id>/path to extensionPath/path, for the pinned
    // ID once known, else for any ID so resolution works before we attach.
    if (this.options.extensionPath) {
      const match = new RegExp(`^${extensionOriginRegexSource(this.extensionId)}(.+)`).exec(url);
      if (match) {
        return path.join(this.options.extensionPath, decodeURIComponent(match[1]));
      }
    }

    // If we have a file URL, we know it's absolute already and points
    // to a location on disk.
    if (utils.isFileUrl(url)) {
      const abs = utils.fileUrlToAbsolutePath(url);
      if (await this.fsUtils.exists(abs)) {
        return abs;
      }

      const net = utils.fileUrlToNetworkPath(url);
      if (await this.fsUtils.exists(net)) {
        return net;
      }

      return abs;
    }

    let pathname: string;
    try {
      const parsed = new URL(url);
      if (!parsed.pathname || parsed.pathname === '/') {
        pathname = 'index.html';
      } else {
        pathname = parsed.pathname;
      }

      if (parsed.protocol === 'webpack-internal:') {
        return undefined;
      }
    } catch {
      pathname = url;
    }

    const extname = path.extname(pathname);
    const pathParts = pathname
      .replace(/^\//, '') // Strip leading /
      .split(/[\/\\]/);
    while (pathParts.length > 0) {
      const joinedPath = '/' + pathParts.join('/');
      const clientPath = await defaultPathMappingResolver(
        joinedPath,
        this.options.pathMapping,
        this.logger,
      );
      if (clientPath) {
        if (!extname && (await this.fsUtils.exists(clientPath + Suffix.Html))) {
          return clientPath + Suffix.Html;
        }
        if (await this.fsUtils.exists(clientPath)) {
          return clientPath;
        }
      }

      pathParts.shift();
    }
  }

  private async sourceMapSourceToAbsolute(url: string, map: Required<IUrlResolution>['map']) {
    if (!this.shouldResolveSourceMap(map.metadata)) {
      return undefined;
    }

    switch (this.vueMapper.getVueHandling(url)) {
      case VueHandling.Omit:
        return undefined;
      case VueHandling.Lookup:
        const vuePath = await this.vueMapper.lookup(url);
        if (vuePath) {
          return fixDriveLetterAndSlashes(vuePath);
        }
        break;
      default:
        // fall through
    }

    url = this.normalizeSourceMapUrl(url);

    const { pathMapping } = this.options;
    const fullSourceEntry = getFullSourceEntry(map.sourceRoot, url);
    let mappedFullSourceEntry = this.sourceMapOverrides.apply(fullSourceEntry);
    if (mappedFullSourceEntry !== fullSourceEntry) {
      mappedFullSourceEntry = fixDriveLetterAndSlashes(mappedFullSourceEntry);
      // Prefixing ../ClientApp is a workaround for a bug in ASP.NET debugging in VisualStudio because the wwwroot is not properly configured
      const clientAppPath = properResolve(
        pathMapping['/'],
        '..',
        'ClientApp',
        properRelative(pathMapping['/'], mappedFullSourceEntry),
      );
      if (
        this.options.clientID === 'visualstudio'
        && fullSourceEntry.startsWith('webpack://')
        && !(await this.fsUtils.exists(mappedFullSourceEntry))
        && (await this.fsUtils.exists(clientAppPath))
      ) {
        return clientAppPath;
      } else {
        return mappedFullSourceEntry;
      }
    }

    if (utils.isFileUrl(url)) {
      return utils.fileUrlToAbsolutePath(url);
    }

    url = utils.decodeSourceMapSource(url);

    if (!path.isAbsolute(url)) {
      return properResolve(
        await getComputedSourceRoot(
          map.sourceRoot,
          map.metadata.compiledPath,
          pathMapping,
          defaultPathMappingResolver,
          this.logger,
        ),
        url,
      );
    }

    return fixDriveLetterAndSlashes(url);
  }

  /**
   * @override
   */
  public absolutePathToUrlRegexp(absolutePath: string) {
    const webRegex = this.absolutePathToWebUrlRegexp(absolutePath);
    const { extensionPath } = this.options;
    if (!extensionPath || !isSubpathOrEqualTo(extensionPath, path.normalize(absolutePath))) {
      return webRegex;
    }

    // The extension's own files are served from chrome-extension://<id>/.
    const urlPath = decodeURIComponent(
      utils.platformPathToUrlPath(path.relative(extensionPath, absolutePath)),
    );
    const extensionRegex = extensionOriginRegexSource(this.extensionId)
      + utils.charRangeToUrlReGroup(urlPath, 0, urlPath.length, true)
      + '($|\\?)';
    return `${extensionRegex}|${webRegex}`;
  }

  private absolutePathToWebUrlRegexp(absolutePath: string) {
    const transform = this.absolutePathToUrlPath(absolutePath);
    let url = transform.url;

    // Make "index" paths optional since some servers, like vercel's serve,
    // allow omitting them.
    let endRegexEscape = url.length;
    if (url.endsWith(Suffix.Index)) {
      endRegexEscape = url.length - Suffix.Index.length - 1;
      url = url.slice(0, endRegexEscape) + `\\/?($|index(\\.html)?)`;
    } else if (url.endsWith(Suffix.Html)) {
      endRegexEscape = url.length - Suffix.Html.length;
      url = url.slice(0, endRegexEscape) + `(\\.html)?`;
    }

    // If there's no base URL, allow the URL to match _any_ protocol
    let startRegexEscape = 0;
    if (transform.needsWildcard) {
      url = wildcardHostname + url;
      startRegexEscape = wildcardHostname.length;
      endRegexEscape += wildcardHostname.length;
    }

    let urlRegex = urlToRegex(url, [startRegexEscape, endRegexEscape]);
    if (transform.segmentMarker) {
      urlRegex = urlRegex.replaceAll(transform.segmentMarker, '[^/?#]+');
    }
    return transform.needsWildcard
      ? `${urlToRegex(utils.absolutePathToFileUrl(absolutePath))}|${urlRegex}`
      : urlRegex;
  }
}
