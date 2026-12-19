/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { EventEmitter } from '../common/events';
import { FileChangeKind, IFileChange, IFileWatcher } from '../common/fileWatcher';
import { fixDriveLetterAndSlashes, forceForwardSlashes } from '../common/pathUtils';
import { ICompiledFileInfo } from './breakpointPredictorCache';
import {
  ISourceMappingProvider,
  SourceMappingIndex,
  SourceMappingIndexes,
} from './sourceMappingIndex';

describe('SourceMappingIndexes', () => {
  let dir: string;
  let watcher: FakeWatcher | undefined;
  let indexes: SourceMappingIndexes;
  let searches: number;
  let reads: string[];

  class FakeWatcher implements IFileWatcher {
    public readonly changes = new EventEmitter<IFileChange>();
    public readonly failures = new EventEmitter<void>();
    public readonly onDidChange = this.changes.event;
    public readonly onDidFail = this.failures.event;
    public watched = true;
    public isWatched() {
      return this.watched;
    }
    public dispose() {
      watcher = undefined;
    }
  }

  /** Compiled files contain the path of the source they map to. */
  const readInfo = async (path: string): Promise<ICompiledFileInfo> => ({
    sourceMapUrl: undefined,
    sources: [{ url: 'x', resolvedPath: (await fs.readFile(path, 'utf-8')).trim() }],
  });

  const provider: ISourceMappingProvider = {
    get mappingGlobs() {
      return [{ cwd: forceForwardSlashes(dir), pattern: '**/*.js', negations: ['**/ignored'] }];
    },
    async createIndex() {
      searches++;
      const index = new SourceMappingIndex();
      for (const name of await fs.readdir(dir)) {
        const path = join(dir, name);
        if (name.endsWith('.js')) {
          index.set(path, (await fs.stat(path)).mtimeMs, await readInfo(path));
        }
      }
      return index;
    },
    async readCompiledFile(path) {
      reads.push(path);
      return readInfo(path);
    },
  };

  const get = (...sourcePaths: string[]) => indexes.get('key', provider, { sourcePaths });
  const compiledFor = async (source: string) =>
    [...((await get(source)).index.get(source) ?? [])].map(m => m.compiledPath);
  const fire = (path: string, kind: FileChangeKind) => watcher?.changes.fire({ path, kind });

  beforeEach(async () => {
    dir = fixDriveLetterAndSlashes(await fs.mkdtemp(join(tmpdir(), 'source-mapping-index-')));
    await fs.writeFile(join(dir, 'a.js'), '/src/a.ts');
    await fs.writeFile(join(dir, 'b.js'), '/src/b.ts');
    searches = 0;
    reads = [];
    indexes = new SourceMappingIndexes({
      watch: () => (watcher = new FakeWatcher()),
    });
  });

  afterEach(async () => {
    indexes.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reuses the index while nothing changes', async () => {
    expect(await compiledFor('/src/a.ts')).to.deep.equal([join(dir, 'a.js')]);
    expect(await compiledFor('/src/b.ts')).to.deep.equal([join(dir, 'b.js')]);
    expect((await get()).live).to.be.true;
    expect(searches).to.equal(1);
    expect(reads).to.be.empty;
  });

  it('applies changes reported by the watcher', async () => {
    await get();

    await fs.writeFile(join(dir, 'a.js'), '/src/a2.ts');
    fire(join(dir, 'a.js'), FileChangeKind.Changed);
    await fs.rm(join(dir, 'b.js'));
    fire(join(dir, 'b.js'), FileChangeKind.Deleted);
    await fs.writeFile(join(dir, 'c.js'), '/src/c.ts');
    fire(join(dir, 'c.js'), FileChangeKind.Created);
    await fs.writeFile(join(dir, 'c.txt'), '/src/txt.ts');
    fire(join(dir, 'c.txt'), FileChangeKind.Created);

    expect(await compiledFor('/src/a.ts')).to.be.empty;
    expect(await compiledFor('/src/a2.ts')).to.deep.equal([join(dir, 'a.js')]);
    expect(await compiledFor('/src/b.ts')).to.be.empty;
    expect(await compiledFor('/src/c.ts')).to.deep.equal([join(dir, 'c.js')]);
    expect(await compiledFor('/src/txt.ts')).to.be.empty;
    expect(searches).to.equal(1);
    expect(reads.sort()).to.deep.equal([join(dir, 'a.js'), join(dir, 'c.js')]);
  });

  it('reads directories that are created, except ignored ones', async () => {
    await get();

    await fs.mkdir(join(dir, 'sub', 'ignored'), { recursive: true });
    await fs.writeFile(join(dir, 'sub', 'd.js'), '/src/d.ts');
    await fs.writeFile(join(dir, 'sub', 'ignored', 'e.js'), '/src/e.ts');
    fire(join(dir, 'sub'), FileChangeKind.Created);

    expect(await compiledFor('/src/d.ts')).to.deep.equal([join(dir, 'sub', 'd.js')]);
    expect(await compiledFor('/src/e.ts')).to.be.empty;

    // also for changes to files in ignored directories
    await fs.writeFile(join(dir, 'sub', 'ignored', 'f.js'), '/src/f.ts');
    fire(join(dir, 'sub', 'ignored', 'f.js'), FileChangeKind.Created);
    expect(await compiledFor('/src/f.ts')).to.be.empty;
    expect(searches).to.equal(1);
  });

  it('waits for late changes to find sources while files are changing', async () => {
    await get();

    await fs.writeFile(join(dir, 'a.js'), '/src/a2.ts');
    fire(join(dir, 'a.js'), FileChangeKind.Changed);
    await fs.writeFile(join(dir, 'c.js'), '/src/c.ts');
    setTimeout(() => fire(join(dir, 'c.js'), FileChangeKind.Created), 50);

    const result = await indexes.get('key', provider, {
      sourcePaths: ['/src/c.ts'],
      awaitRecentChanges: true,
    });
    expect(result.index.get('/src/c.ts')?.size).to.equal(1);
  });

  it('re-reads stale files for requested sources if the watcher missed them', async () => {
    await get();

    await fs.writeFile(join(dir, 'a.js'), '/src/a2.ts');
    const future = new Date(Date.now() + 10_000);
    await fs.utimes(join(dir, 'a.js'), future, future);

    expect(await compiledFor('/src/a.ts')).to.be.empty;
    expect(await compiledFor('/src/a2.ts')).to.deep.equal([join(dir, 'a.js')]);
    expect(searches).to.equal(1);
  });

  it('searches again if the watcher fails', async () => {
    await get();
    watcher!.failures.fire();

    const result = await get();
    expect(searches).to.equal(2);
    expect(result.live).to.be.false;
  });

  it('is not live if files are not watched', async () => {
    indexes = new SourceMappingIndexes({
      watch: () => {
        watcher = new FakeWatcher();
        watcher.watched = false;
        return watcher;
      },
    });

    const [a, b] = await Promise.all([get(), get()]);
    expect(a.live).to.be.false;
    expect(b.index).to.equal(a.index); // in-flight search was shared
    expect(searches).to.equal(1);

    await get();
    expect(searches).to.equal(2);
  });

  it('searches again if a watched directory changes', async () => {
    await get();
    fire(dir, FileChangeKind.Deleted);
    await get();
    expect(searches).to.equal(2);
  });
});
