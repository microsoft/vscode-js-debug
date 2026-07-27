/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import * as path from 'path';
import { upcastPartial } from '../../common/objUtils';
import { FsPromises } from '../../ioc-extras';
import { mergeListSwitch } from './browserArgs';
import {
  createExtensionTargetFilter,
  extensionIdFromManifestKey,
  extensionIdFromPath,
  extensionProfileDirName,
  extensionUrlId,
  findBackgroundCandidates,
  isExtensionServiceWorker,
  isSameExtensionManifest,
  readExtensionManifest,
  resolveExpectedExtensionId,
  resolveExtensionPath,
} from './extensionId';

const fakeFs = (files: Record<string, string>, realpaths: Record<string, string> = {}) =>
  upcastPartial<FsPromises>({
    readFile: (async (p: string) => {
      const content = files[p];
      if (content === undefined) {
        throw new Error(`ENOENT: ${p}`);
      }
      return content;
    }) as FsPromises['readFile'],
    realpath: (async (p: string) => realpaths[p] ?? p) as FsPromises['realpath'],
  });

const id = (letter: string) => letter.repeat(32);
const sw = (extId: string, file = 'background.js') => ({
  type: 'service_worker',
  url: `chrome-extension://${extId}/${file}`,
});

describe('extension ids', () => {
  // The expected IDs below were read from Chrome (Extensions.loadUnpacked) for
  // the same inputs, except the POSIX one, which follows Chromium's UTF-8 rule.

  it('computes the ID from a manifest key', () => {
    expect(extensionIdFromManifestKey('asijfbasodfbaisdbgfadpoi')).to.equal(
      'pmibbgkjjblgjckkednpcekcggjomlng',
    );
  });

  it('hashes Windows paths as UTF-16LE with an upper-case drive', () => {
    const expected = 'khnlffeiafegdbgmfleeakikikmfppaj';
    expect(extensionIdFromPath('C:\\js-debug-ext\\My Extension', 'win32')).to.equal(expected);
    expect(extensionIdFromPath('c:\\js-debug-ext\\My Extension', 'win32')).to.equal(expected);
    expect(extensionIdFromPath('C:/js-debug-ext/My Extension', 'win32')).to.equal(expected);
    expect(extensionIdFromPath('C:\\js-debug-ext\\x\\..\\My Extension', 'win32')).to.equal(
      expected,
    );
  });

  it('keeps a trailing separator on Windows, as Chrome does', () => {
    expect(extensionIdFromPath('C:\\js-debug-ext\\My Extension\\', 'win32')).to.equal(
      'lneememimiddnnenfccadgilgaajgfpl',
    );
  });

  it('hashes POSIX paths as UTF-8', () => {
    expect(extensionIdFromPath('/home/user/my-extension', 'linux')).to.equal(
      'nilnepjhjgfacmijbmgplkmpgnbgekgi',
    );
  });

  it('prefers the manifest key, as an exact ID', async () => {
    const fs = fakeFs({
      [path.join('/ext', 'manifest.json')]: JSON.stringify({ key: 'asijfbasodfbaisdbgfadpoi' }),
    });
    expect(await resolveExpectedExtensionId('/ext', fs, 'linux')).to.deep.equal({
      id: 'pmibbgkjjblgjckkednpcekcggjomlng',
      exact: true,
    });
  });

  it('hashes the real path on POSIX when there is no key, as a hint', async () => {
    const fs = fakeFs(
      { [path.join('/link', 'manifest.json')]: '{}' },
      { '/link': '/home/user/my-extension' },
    );
    expect(await resolveExpectedExtensionId('/link', fs, 'linux')).to.deep.equal({
      id: 'nilnepjhjgfacmijbmgplkmpgnbgekgi',
      exact: false,
    });
  });

  it('returns undefined without a readable manifest', async () => {
    expect(await resolveExpectedExtensionId('/nope', fakeFs({}), 'linux')).to.be.undefined;
  });

  it('keeps profile directory names short and path-specific', () => {
    const a = extensionProfileDirName('/a/dist', id('a'));
    const b = extensionProfileDirName('/b/dist', id('a'));
    expect(a).to.match(/^js-debug-ext-a{8}-[0-9a-f]{8}$/);
    expect(a).to.not.equal(b);
  });
});

describe('extension manifest', () => {
  const read = (manifest: object) =>
    readExtensionManifest(
      '/ext',
      fakeFs({ [path.join('/ext', 'manifest.json')]: JSON.stringify(manifest) }),
    );

  it('reads an MV3 service worker', async () => {
    expect(
      (await read({ background: { service_worker: './dist/bg.js' } }))?.background,
    ).to.deep.equal({ serviceWorker: '/dist/bg.js' });
  });

  it('reads an MV2 background page', async () => {
    expect((await read({ background: { page: 'bg.html' } }))?.background).to.deep.equal({
      page: '/bg.html',
    });
  });

  it('maps MV2 background scripts to the generated page', async () => {
    expect((await read({ background: { scripts: ['a.js'] } }))?.background).to.deep.equal({
      page: '/_generated_background_page.html',
    });
  });
});

describe('extension target filter', () => {
  it('requires the exact ID, even for the same script name', () => {
    const filter = createExtensionTargetFilter(id('a'));
    expect(filter(sw(id('a')))).to.be.true;
    expect(filter(sw(id('b')))).to.be.false;
  });

  it('accepts only service workers and pages', () => {
    const filter = createExtensionTargetFilter(id('a'));
    expect(filter({ type: 'page', url: `chrome-extension://${id('a')}/popup.html` })).to.be.true;
    expect(filter({ type: 'iframe', url: `chrome-extension://${id('a')}/x.html` })).to.be.false;
    expect(filter({ type: 'page', url: 'https://example.com/' })).to.be.false;
  });

  it('recognizes extension service workers', () => {
    expect(isExtensionServiceWorker(sw(id('a')))).to.be.true;
    expect(isExtensionServiceWorker({ type: 'service_worker', url: 'https://x.com/sw.js' })).to.be
      .false;
    expect(isExtensionServiceWorker({ type: 'page', url: `chrome-extension://${id('a')}/` })).to.be
      .false;
  });

  it('parses only valid extension IDs', () => {
    expect(extensionUrlId(`chrome-extension://${id('p')}/a.js`)).to.equal(id('p'));
    expect(extensionUrlId(`chrome-extension://${id('q')}/a.js`)).to.be.undefined;
    expect(extensionUrlId(`chrome-extension://${id('a').slice(1)}/a.js`)).to.be.undefined;
  });
});

describe('findBackgroundCandidates', () => {
  const background = { serviceWorker: '/background.js' };

  it('finds extensions running the background script, once each', () => {
    const page = { type: 'page', url: `chrome-extension://${id('b')}/background.js` };
    expect(
      findBackgroundCandidates([sw(id('b')), sw(id('b')), sw(id('c'), 'x.js'), page], background)
        .map(t => t.url),
    ).to.deep.equal([sw(id('b')).url]);
  });

  it('returns every extension sharing the script name, to be confirmed', () => {
    expect(findBackgroundCandidates([sw(id('b')), sw(id('c'))], background)).to.have.length(2);
  });

  it('finds nothing without a manifest background', () => {
    expect(findBackgroundCandidates([sw(id('b'))], undefined)).to.be.empty;
  });
});

describe('isSameExtensionManifest', () => {
  const local = { name: 'My Extension', version: '1.2.3' };

  it('matches on name and version', () => {
    expect(isSameExtensionManifest(local, { name: 'My Extension', version: '1.2.3' })).to.be.true;
  });

  it('rejects other extensions and unreadable manifests', () => {
    expect(isSameExtensionManifest(local, { name: 'Other', version: '1.2.3' })).to.be.false;
    expect(isSameExtensionManifest(local, { name: 'My Extension', version: '2' })).to.be.false;
    expect(isSameExtensionManifest(local, undefined)).to.be.false;
  });
});

describe('resolveExtensionPath', () => {
  it('resolves relative paths against the webRoot', () => {
    expect(resolveExtensionPath({ extensionPath: 'dist', webRoot: path.resolve('/w') })).to.equal(
      path.resolve('/w', 'dist'),
    );
  });

  it('falls back to the root path', () => {
    expect(resolveExtensionPath({ extensionPath: 'dist', rootPath: path.resolve('/r') })).to.equal(
      path.resolve('/r', 'dist'),
    );
  });

  it('keeps absolute paths', () => {
    const abs = path.resolve('/abs/dist');
    expect(resolveExtensionPath({ extensionPath: abs, webRoot: path.resolve('/w') })).to.equal(
      abs,
    );
  });

  it('is undefined when unset', () => {
    expect(resolveExtensionPath({ extensionPath: null })).to.be.undefined;
  });
});

describe('mergeListSwitch', () => {
  it('adds a switch that is not present', () => {
    expect(mergeListSwitch(['--foo'], '--load-extension', ['/a'])).to.deep.equal([
      '--foo',
      '--load-extension=/a',
    ]);
  });

  it('joins with values the user already passed', () => {
    expect(
      mergeListSwitch(
        ['--disable-features=A,B', '--x', '--disable-features=C'],
        '--disable-features',
        ['DisableLoadExtensionCommandLineSwitch'],
      ),
    ).to.deep.equal(['--x', '--disable-features=A,B,C,DisableLoadExtensionCommandLineSwitch']);
  });

  it('does not duplicate values', () => {
    expect(mergeListSwitch(['--load-extension=/a'], '--load-extension', ['/a'])).to.deep.equal([
      '--load-extension=/a',
    ]);
  });

  it('does not touch switches sharing a prefix', () => {
    expect(mergeListSwitch(['--load-extension-x=1'], '--load-extension', ['/a'])).to.deep.equal([
      '--load-extension-x=1',
      '--load-extension=/a',
    ]);
  });
});
