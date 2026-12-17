/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FileChangeKind, IFileChange, NodeFileWatcherFactory } from './fileWatcher';

describe('NodeFileWatcherFactory', () => {
  class PlatformWatcherFactory extends NodeFileWatcherFactory {
    constructor(protected override readonly platform: string) {
      super();
    }
  }

  it('does not watch on Linux', () => {
    expect(new PlatformWatcherFactory('linux').watch(tmpdir())).to.be.undefined;
  });

  if (process.platform === 'win32' || process.platform === 'darwin') {
    it('reports changes recursively', async function() {
      this.timeout(10_000);
      const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'file-watcher-')));
      await fs.mkdir(join(dir, 'sub'));
      const watcher = new NodeFileWatcherFactory().watch(dir)!;
      try {
        const file = join(dir, 'sub', 'a.js');
        const seen = new Promise<IFileChange>(resolve =>
          watcher.onDidChange(c => c.path === file && resolve(c))
        );
        // macOS can take a moment to start reporting events
        await new Promise(r => setTimeout(r, 100));
        await fs.writeFile(file, 'hello');
        expect((await seen).kind).to.be.oneOf([FileChangeKind.Created, FileChangeKind.Changed]);
      } finally {
        watcher.dispose();
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  }
});
