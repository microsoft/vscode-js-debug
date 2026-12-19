/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fs } from 'fs';
import { join } from 'path';
import { BinaryReader, BinaryWriter } from '../common/binaryEncoding';
import { Logger } from '../common/logging/logger';
import { CacheTree } from '../common/sourceMaps/cacheTree';
import { AnyLaunchConfiguration } from '../configuration';
import { getTestDir } from '../test/createFileTree';
import {
  BreakpointPredictorCachedState,
  deserializeCacheState,
  serializeCacheState,
} from './breakpointPredictorCache';

describe('BreakpointPredictorCachedState', () => {
  const makeState = () => ({
    children: {
      out: {
        data: { type: 0 as const, mtime: 1234.5 },
        children: {
          'a.js': {
            data: {
              type: 1 as const,
              mtime: 42,
              extracted: {
                sourceMapUrl: 'file:///out/a.js.map',
                sources: [{ url: '../src/a.ts', resolvedPath: '/src/a.ts' }],
              },
            },
            children: {},
          },
          'inline-ü.js': {
            data: {
              type: 1 as const,
              mtime: 43,
              extracted: {
                sourceMapUrl: undefined,
                sources: [
                  { url: 'b.ts', resolvedPath: '/src/b.ts' },
                  { url: 'c.ts', resolvedPath: '/src/ç.ts' },
                ],
              },
            },
            children: {},
          },
          'nomap.js': {
            data: { type: 1 as const, mtime: 44, extracted: undefined },
            children: {},
          },
          incomplete: { children: {} },
        },
      },
    },
  });

  it('round-trips binary encoding', () => {
    const w = new BinaryWriter(16); // small chunks to exercise chunk boundaries
    const values = [0, 1, 127, 128, 300, 2 ** 31, 2 ** 53 - 1];
    values.forEach(v => w.uint(v));
    w.f64(-1.5);
    w.string('');
    w.string('hello wörld');
    w.string('x'.repeat(100));
    const buf = Buffer.concat(w.finish());
    expect(buf.length).to.equal(w.length);

    const r = new BinaryReader(buf);
    expect(values.map(() => r.uint())).to.deep.equal(values);
    expect(r.f64()).to.equal(-1.5);
    expect(r.string()).to.equal('');
    expect(r.string()).to.equal('hello wörld');
    expect(r.string()).to.equal('x'.repeat(100));
    expect(r.done).to.be.true;
    expect(() => r.u8()).to.throw(RangeError);
  });

  it('round-trips the cache state', () => {
    const data = Buffer.concat(serializeCacheState('key', makeState()));
    expect(deserializeCacheState('key', data)).to.deep.equal(makeState());
  });

  it('rejects state for a different key', () => {
    const data = Buffer.concat(serializeCacheState('key', makeState()));
    expect(deserializeCacheState('other', data)).to.be.undefined;
  });

  describe('persistence', () => {
    const dir = getTestDir();
    const create = () =>
      new BreakpointPredictorCachedState(
        { __workspaceCachePath: dir } as Partial<AnyLaunchConfiguration> as AnyLaunchConfiguration,
        Logger.null,
      );

    afterEach(() => fs.rm(dir, { recursive: true, force: true }));

    it('stores and loads per key', async () => {
      const a = create();
      a.store('k1', makeState());
      a.store('k2', CacheTree.root());
      await a.flush();

      const b = create();
      expect(await b.load('k1')).to.deep.equal(makeState());
      expect(await b.load('k2')).to.deep.equal({ children: {} });
      expect(await b.load('k3')).to.be.undefined;
    });

    it('ignores and cleans up corrupted and legacy caches', async () => {
      await fs.mkdir(join(dir, 'bp-predict'), { recursive: true });
      await fs.writeFile(join(dir, 'bp-predict.json'), '{}');

      const a = create();
      a.store('k1', makeState());
      await a.flush();

      const [file] = await fs.readdir(join(dir, 'bp-predict'));
      await fs.writeFile(join(dir, 'bp-predict', file), 'garbage');
      expect(await create().load('k1')).to.be.undefined;
      await expect(fs.stat(join(dir, 'bp-predict.json'))).to.eventually.be.rejected;
    });
  });
});
