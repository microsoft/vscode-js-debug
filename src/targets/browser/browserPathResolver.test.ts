/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fsPromises } from 'fs';
import * as path from 'path';
import { stub } from 'sinon';
import { IVueFileMapper, VueFileMapper, VueHandling } from '../../adapter/vueFileMapper';
import { FileGlobList } from '../../common/fileGlobList';
import { IFsUtils, LocalFsUtils } from '../../common/fsUtils';
import { Logger } from '../../common/logging/logger';
import { upcastPartial } from '../../common/objUtils';
import { fixDriveLetter } from '../../common/pathUtils';
import { ISourceMapMetadata, SourceMap } from '../../common/sourceMaps/sourceMap';
import {
  absolutePathToFileUrl,
  resetCaseSensitivePaths,
  setCaseSensitivePaths,
  urlToRegex,
} from '../../common/urlUtils';
import { defaultSourceMapPathOverrides } from '../../configuration';
import { BrowserSourcePathResolver, IOptions } from '../../targets/browser/browserPathResolver';
import { testFixturesDir } from '../../test/test';

export const testVueMapper: IVueFileMapper = {
  configFingerprint: 'test',
  lookup: async url => path.join(testFixturesDir, 'web', 'looked up', url),
  getVueHandling: url =>
    url.includes('lookup.vue')
      ? VueHandling.Lookup
      : url.includes('omit.vue')
      ? VueHandling.Omit
      : VueHandling.Unhandled,
};

describe('BrowserPathResolver', () => {
  let fsUtils: LocalFsUtils;

  before(() => setCaseSensitivePaths(false));

  beforeEach(() => {
    fsUtils = new LocalFsUtils(fsPromises);
    stub(fsUtils, 'exists').callsFake(path => {
      switch (path) {
        case 'c:\\Users\\user\\Source\\Repos\\Angular Project\\ClientApp\\src\\app\\app.component.html':
          return Promise.resolve(true);
        case 'c:\\Users\\user\\Source\\Repos\\Angular Project\\wwwroot\\src\\app\\app.component.html':
          return Promise.resolve(false);
        default:
          return Promise.resolve(false);
      }
    });
  });

  after(() => resetCaseSensitivePaths());

  describe('vue', () => {
    const resolver = new BrowserSourcePathResolver(
      testVueMapper,
      fsUtils,
      {
        workspaceFolder: testFixturesDir,
        pathMapping: { '/': path.join(testFixturesDir, 'web') },
        clientID: 'vscode',
        baseUrl: 'http://localhost:1234/',
        sourceMapOverrides: defaultSourceMapPathOverrides(path.join(testFixturesDir, 'web')),
        localRoot: null,
        remoteRoot: null,
        resolveSourceMapLocations: null,
        remoteFilePrefix: undefined,
      },
      Logger.null,
    );

    const fakeMap = {
      metadata: {
        compiledPath: path.join(testFixturesDir, 'web', 'bundle.js'),
        sourceMapUrl: path.join(testFixturesDir, 'web', 'bundle.map.js'),
      } as ISourceMapMetadata,
    } as unknown as SourceMap;

    it('looks up vue paths', async () => {
      expect(
        await resolver.urlToAbsolutePath({
          url: 'lookup.vue',
          map: fakeMap,
        }),
      ).to.equal(fixDriveLetter(path.join(testFixturesDir, 'web', 'looked up', 'lookup.vue')));
    });

    it('omits vue paths', async () => {
      expect(
        await resolver.urlToAbsolutePath({
          url: 'omit.vue',
          map: fakeMap,
        }),
      ).to.be.undefined;
    });

    it('uses default handling', async () => {
      expect(
        await resolver.urlToAbsolutePath({
          url: 'whatever.vue',
          map: fakeMap,
        }),
      ).to.equal(fixDriveLetter(path.join(testFixturesDir, 'web', 'whatever.vue')));
    });

    describe('VueFileMapper', () => {
      const mapper = new VueFileMapper(
        new FileGlobList({ rootPath: testFixturesDir, patterns: ['**/*.vue'] }),
        {
          streamChildrenWithSourcemaps() {
            return Promise.resolve([]);
          },
          streamAllChildren(_files, onChild) {
            return Promise.all([
              onChild(path.join(testFixturesDir, 'web', 'a.vue')),
              onChild(path.join(testFixturesDir, 'web', 'b.vue')),
            ]);
          },
        },
      );

      it('has correct vue handling', () => {
        const ttable = new Map([
          ['webpack:///hello.vue?f00d', VueHandling.Lookup],
          ['webpack:///./components/hello.vue?f00d', VueHandling.Omit],
          ['webpack:///unrelated.js', VueHandling.Unhandled],
        ]);

        for (const [sourceUrl, expected] of ttable.entries()) {
          expect(mapper.getVueHandling(sourceUrl)).to.equal(expected);
        }
      });

      it('maps basenames to disk', async () => {
        expect(await mapper.lookup('webpack:///a.vue?f00d')).to.equal(
          path.join(testFixturesDir, 'web', 'a.vue'),
        );
        expect(await mapper.lookup('webpack:///q.vue?f00d')).to.be.undefined;
        expect(await mapper.lookup('webpack:///unrelated.js')).to.be.undefined;
      });
    });
  });

  class FakeLocalFsUtils {
    exists(path: string): Promise<boolean> {
      switch (path) {
        case 'c:\\Users\\user\\Source\\Repos\\Angular Project\\ClientApp\\src\\app\\app.component.html':
        case 'c:\\Users\\user\\Source\\Repos\\Angular Project\\ClientApp\\src\\components\\Component.vue':
          return Promise.resolve(true);
        case 'c:\\Users\\user\\Source\\Repos\\Angular Project\\wwwroot\\src\\app\\app.component.html':
        case 'c:\\Users\\user\\Source\\Repos\\Angular Project\\wwwroot\\src\\components\\Component.vue':
          return Promise.resolve(false);
        default:
          throw Error(`Unknown path ${path}`);
      }
    }
  }

  describe('extensions', () => {
    const extensionPath = path.join(testFixturesDir, 'ext');
    const extId = 'abcdefghijklmnopabcdefghijklmnop';
    const otherId = 'ponmlkjihgfedcbaponmlkjihgfedcba';
    const resolver = () =>
      new BrowserSourcePathResolver(
        testVueMapper,
        fsUtils,
        {
          workspaceFolder: testFixturesDir,
          pathMapping: { '/': path.join(testFixturesDir, 'web') },
          clientID: 'vscode',
          sourceMapOverrides: {},
          localRoot: null,
          remoteRoot: null,
          resolveSourceMapLocations: null,
          remoteFilePrefix: undefined,
          extensionPath,
        },
        Logger.null,
      );

    const matches = (regex: string | undefined, url: string) => new RegExp(regex!).test(url);

    it('maps extension URLs of any ID to disk before the ID is known', async () => {
      expect(
        await resolver().urlToAbsolutePath({ url: `chrome-extension://${extId}/lib/a%20b.js` }),
      ).to.equal(path.join(extensionPath, 'lib', 'a b.js'));
    });

    it('maps only the pinned ID once known', async () => {
      const r = resolver();
      r.pinExtensionId(extId);
      expect(await r.urlToAbsolutePath({ url: `chrome-extension://${extId}/a.js` })).to.equal(
        path.join(extensionPath, 'a.js'),
      );
      expect(await r.urlToAbsolutePath({ url: `chrome-extension://${otherId}/a.js` })).to.not
        .equal(path.join(extensionPath, 'a.js'));
    });

    it('does not map the bare extension origin', async () => {
      expect(await resolver().urlToAbsolutePath({ url: `chrome-extension://${extId}/` })).to.not
        .equal(path.join(extensionPath, 'index.html'));
    });

    it('matches files in the extension to its URLs, for breakpoints', () => {
      const regex = resolver().absolutePathToUrlRegexp(path.join(extensionPath, 'lib', 'bg.js'));
      expect(matches(regex, `chrome-extension://${extId}/lib/bg.js`)).to.be.true;
      expect(matches(regex, `chrome-extension://${otherId}/lib/bg.js`)).to.be.true;
      expect(matches(regex, `chrome-extension://${extId}/lib/other.js`)).to.be.false;
    });

    it('matches only the pinned ID once known', () => {
      const r = resolver();
      r.pinExtensionId(extId);
      const regex = r.absolutePathToUrlRegexp(path.join(extensionPath, 'bg.js'));
      expect(matches(regex, `chrome-extension://${extId}/bg.js`)).to.be.true;
      expect(matches(regex, `chrome-extension://${otherId}/bg.js`)).to.be.false;
    });

    it('leaves files outside the extension alone', () => {
      const regex = resolver().absolutePathToUrlRegexp(path.join(testFixturesDir, 'web', 'a.js'));
      expect(regex).to.not.contain('chrome-extension');
    });

    it('keeps the resolution fingerprint when the ID is pinned', () => {
      const r = resolver();
      const before = r.resolutionFingerprint;
      r.pinExtensionId(extId);
      expect(r.resolutionFingerprint).to.equal(before);
    });
  });

  describe('absolutePathToUrl', () => {
    const resolver = (options: Partial<IOptions> = {}) =>
      new BrowserSourcePathResolver(
        testVueMapper,
        fsUtils,
        {
          workspaceFolder: testFixturesDir,
          pathMapping: {
            '/': path.join(testFixturesDir, 'web'),
            '/sibling': path.join(testFixturesDir, 'sibling-dir'),
            'https://example.com/abs': path.join(testFixturesDir, 'abs'),
          },
          clientID: 'vscode',
          baseUrl: 'http://localhost:1234/',
          sourceMapOverrides: defaultSourceMapPathOverrides(path.join(testFixturesDir, 'web')),
          localRoot: null,
          remoteRoot: null,
          resolveSourceMapLocations: null,
          remoteFilePrefix: undefined,
          ...options,
        },
        Logger.null,
      );

    describe('wildcard path mappings', () => {
      const webRoot = path.join(testFixturesDir, 'web');
      const localRoot = path.join(testFixturesDir, 'client');
      const serverPath = '/assets/*/scripts';

      it('maps a versioned URL to a fixed local folder', async () => {
        const localFile = path.join(localRoot, 'app.js');
        (fsUtils.exists as ReturnType<typeof stub>).withArgs(localFile).resolves(true);
        const target = resolver({ pathMapping: { '/': webRoot, [serverPath]: localRoot } });
        expect(
          await target.urlToAbsolutePath({
            url: 'http://localhost:1234/assets/11.00/scripts/app.js',
          }),
        )
          .to.equal(localFile);
      });

      it('matches different deployed versions when installing a breakpoint', () => {
        const target = resolver({ pathMapping: { '/': webRoot, [serverPath]: localRoot } });
        const pattern = new RegExp(target.absolutePathToUrlRegexp(path.join(localRoot, 'app.js')));
        expect(pattern.test('http://localhost:1234/assets/11.00/scripts/app.js')).to.be.true;
        expect(pattern.test('http://localhost:1234/assets/12.00/scripts/app.js')).to.be.true;
        expect(pattern.test('http://localhost:1234/assets/11/00/scripts/app.js')).to.be.false;
      });
    });

    it('selects webRoot correctly', () => {
      const e1 = 'http://localhost:1234/foo/bar(\\.html)?';
      expect(
        resolver().absolutePathToUrlRegexp(path.join(testFixturesDir, 'web', 'foo', 'bar.html')),
      ).to.equal(urlToRegex(e1, [0, e1.length - 9]));

      const e2 = 'http://localhost:1234/sibling/foo/bar(\\.html)?';
      expect(
        resolver().absolutePathToUrlRegexp(
          path.join(testFixturesDir, 'sibling-dir', 'foo', 'bar.html'),
        ),
      ).to.equal(urlToRegex(e2, [0, e2.length - 9]));
    });

    it('falls back if not in any webroot', () => {
      const e = 'http://localhost:1234/../foo/bar(\\.html)?';
      expect(
        resolver().absolutePathToUrlRegexp(path.join(testFixturesDir, 'foo', 'bar.html')),
      ).to.equal(urlToRegex(e, [0, e.length - 9]));
    });

    it('matches any path if no baseUrl is present', () => {
      const filePath = path.join(testFixturesDir, 'web', 'foo.js');
      expect(resolver({ baseUrl: undefined }).absolutePathToUrlRegexp(filePath)).to.equal(
        urlToRegex(absolutePathToFileUrl(filePath))
          + '|[hH][tT][tT][pP][sS]?:\\/\\/[^\\/]+\\/[fF][oO][oO]\\.[jJ][sS]($|\\?)',
      );
    });

    it('does not mangle absolute pathmapping', () => {
      expect(
        resolver({ baseUrl: undefined }).absolutePathToUrlRegexp(
          path.join(testFixturesDir, 'abs', 'x.js'),
        ),
      ).to.equal(urlToRegex('https://example.com/abs/x.js'));
    });

    it('allows overriding resolution of workspaceFolder (for #1308)', () => {
      expect(
        resolver({
          pathMapping: {
            '/': path.join(testFixturesDir, 'web'),
            '/override': path.join(testFixturesDir, 'web'),
          },
        }).absolutePathToUrlRegexp(path.join(testFixturesDir, 'web', 'x.js')),
      ).to.equal(urlToRegex('http://localhost:1234/override/x.js'));
    });
  });

  it('decodes relative source map source URLs', async () => {
    const webRoot = path.join(testFixturesDir, 'web');
    const resolver = new BrowserSourcePathResolver(
      testVueMapper,
      fsUtils,
      {
        workspaceFolder: testFixturesDir,
        pathMapping: { '/': webRoot },
        clientID: 'vscode',
        baseUrl: 'http://localhost:1234/',
        sourceMapOverrides: defaultSourceMapPathOverrides(webRoot),
        localRoot: null,
        remoteRoot: null,
        resolveSourceMapLocations: null,
        remoteFilePrefix: undefined,
      },
      Logger.null,
    );

    expect(
      await resolver.urlToAbsolutePath({
        url: '%5Bfoo%5D.ts',
        map: upcastPartial<SourceMap>({
          metadata: {
            compiledPath: path.join(webRoot, 'bundle.js'),
            sourceMapUrl: path.join(webRoot, 'bundle.js.map'),
          },
        }),
      }),
    ).to.equal(fixDriveLetter(path.join(webRoot, '[foo].ts')));
  });

  [
    [
      'visualstudio',
      'webpack:///src/app/app.component.html',
      'ClientApp',
      'src\\app\\app.component.html',
    ],
    [
      'visualstudio',
      'webpack://vue-app/src/components/Component.vue',
      'ClientApp',
      'src\\components\\Component.vue',
    ],
    [
      'vscode',
      'webpack:///src/app/app.component.html',
      'wwwroot',
      'src\\app\\app.component.html',
    ],
  ].forEach(([client, url, folder, relativePath]) => {
    it(`returns ${folder} for ${client} and ${url} if the webroot path doesn't exist and the modified path does`, async () => {
      const webRoot = 'c:\\Users\\user\\Source\\Repos\\Angular Project\\wwwroot';

      const resolver = new BrowserSourcePathResolver(
        testVueMapper,
        new FakeLocalFsUtils() as IFsUtils,
        {
          workspaceFolder: testFixturesDir,
          pathMapping: { '/': webRoot },
          clientID: client,
          baseUrl: 'http://localhost:60318/',
          sourceMapOverrides: defaultSourceMapPathOverrides(webRoot),
          localRoot: null,
          remoteRoot: null,
          resolveSourceMapLocations: null,
          remoteFilePrefix: undefined,
        },
        await Logger.test(),
      );

      const absolutePath = await resolver.urlToAbsolutePath({
        url,
        map: upcastPartial<SourceMap>({ metadata: { sourceMapUrl: '', compiledPath: 'x' } }),
      });

      expect(absolutePath).to.equal(
        `c:\\Users\\user\\Source\\Repos\\Angular Project\\${folder}\\${relativePath}`,
      );
    });
  });
});
