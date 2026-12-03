/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fs } from 'fs';
import { join } from 'path';
import { createFileTree, getTestDir } from '../../test/createFileTree';
import { FsWorkerPool } from './fsWorkerPool';

describe('FsWorkerPool', () => {
  const dir = getTestDir();
  const map = JSON.stringify({ version: 3, sources: ['a.ts'], mappings: '' });

  before(() =>
    createFileTree(dir, {
      'inline.js': `x\n//# sourceMappingURL=data:application/json;base64,${
        Buffer.from(map).toString('base64')
      }`,
      'external.js': 'x\n//# sourceMappingURL=external.js.map',
      'external.js.map': map,
      'none.js': 'x',
    })
  );

  after(() => fs.rm(dir, { recursive: true, force: true }));

  it('runs requests in workers', async function() {
    this.timeout(20_000); // workers load TypeScript in tests
    const pool = new FsWorkerPool(join(__dirname, 'fsWorker.ts'), 2);
    const results = await Promise.all([
      pool.request({ op: 'skimCompiledFile', path: join(dir, 'inline.js') }),
      pool.request({ op: 'skimCompiledFile', path: join(dir, 'external.js') }),
      pool.request({ op: 'skimCompiledFile', path: join(dir, 'none.js') }),
      pool.request({ op: 'skimSourceMapFile', path: join(dir, 'external.js.map') }),
    ]);

    expect(results).to.deep.equal([
      { inline: true, skimmed: { sourceRoot: '', sources: ['a.ts'] } },
      { inline: false, url: 'external.js.map' },
      undefined,
      { sourceRoot: '', sources: ['a.ts'] },
    ]);

    await expect(pool.request({ op: 'skimCompiledFile', path: join(dir, 'missing.js') })).to
      .eventually.be.rejected;
    expect(pool.available).to.be.true;
  });

  it('disables itself if workers fail', async () => {
    const pool = new FsWorkerPool(join(dir, 'does-not-exist.js'), 1);
    await expect(pool.request({ op: 'skimCompiledFile', path: join(dir, 'none.js') })).to
      .eventually.be.rejected;
    expect(pool.available).to.be.false;
  });
});
