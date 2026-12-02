/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { upcastPartial } from '../common/objUtils';
import { AnyLaunchConfiguration } from '../configuration';
import { BreakpointPredictorCachedState, writeJsonToFile } from './breakpointPredictor';

describe('BreakpointPredictorCachedState', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'js-debug-bp-cache-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('matches JSON.stringify output for nested structures and edge values', async () => {
    const inlineSym = Symbol('inline');
    const payload = {
      str: 'hello "world"\n\t\\',
      num: 42,
      nonFinite: [NaN, Infinity, -Infinity],
      bools: [true, false, null],
      omitted: undefined,
      withUndefinedInArray: [1, undefined, Symbol('x'), () => {}, 2],
      withSymbolKey: { [inlineSym]: 'ignored', visible: 'kept' },
      withToJson: { toJSON: () => ({ serialized: true }) },
    };

    const target = path.join(tempDir, 'edge.json');
    await writeJsonToFile(target, payload);

    const written = await fs.readFile(target, 'utf-8');
    expect(written).to.equal(JSON.stringify(payload));
  });

  it('streams large caches across multiple chunks and loads them back', async () => {
    const entries: Record<string, { compiledPath: string; discovered: unknown[] }> = {};
    for (let i = 0; i < 2000; i++) {
      entries[`/workspace/out/module_${i}.js`] = {
        compiledPath: `/workspace/out/module_${i}.js`,
        discovered: [{ sourceUrl: `file:///workspace/src/module_${i}.ts`, mtime: 1700000000000 + i }],
      };
    }

    const config = upcastPartial<AnyLaunchConfiguration>({ __workspaceCachePath: tempDir });
    const writer = new BreakpointPredictorCachedState<typeof entries>(config);
    await writer.store(entries);

    const stat = await fs.stat(path.join(tempDir, 'bp-predict.json'));
    expect(stat.size).to.be.greaterThan(128 * 1024);

    const reader = new BreakpointPredictorCachedState<typeof entries>(config);
    const loaded = await reader.load();
    expect(loaded).to.deep.equal(entries);
  });
});
