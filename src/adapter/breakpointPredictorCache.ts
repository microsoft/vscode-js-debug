/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { inject, injectable } from 'inversify';
import * as path from 'path';
import { BinaryReader, BinaryWriter } from '../common/binaryEncoding';
import { ILogger, LogTag } from '../common/logging';
import { CacheTree } from '../common/sourceMaps/cacheTree';
import { ISearchStateCache } from '../common/sourceMaps/sourceMapRepository';
import { GlobCached, IGlobCached } from '../common/sourceMaps/turboGlobStream';
import { AnyLaunchConfiguration } from '../configuration';

/** A source discovered in a compiled file's sourcemap. */
export interface IDiscoveredSource {
  /** URL of the source as it appears in the sourcemap. */
  url: string;
  /** Absolute path the source resolved to. */
  resolvedPath: string;
}

/** Information about a compiled file that has a sourcemap. */
export interface ICompiledFileInfo {
  /**
   * URL of the sourcemap, or undefined if it's inline in the compiled file.
   * Inline maps are re-read from the file when they're needed, rather than
   * keeping their (potentially large) data URIs in memory.
   */
  sourceMapUrl: string | undefined;
  /** Sources that were resolved from the map. */
  sources: readonly IDiscoveredSource[];
}

type CacheState = CacheTree<IGlobCached<ICompiledFileInfo | undefined>>;

const cacheDirName = 'bp-predict';
const legacyCacheFileName = 'bp-predict.json';
const magic = 0x5042534a; // 'JSBP' little-endian
const formatVersion = 1;
const maxCacheFileAge = 30 * 24 * 60 * 60 * 1000;

const writeFileInfo = (w: BinaryWriter, info: ICompiledFileInfo | undefined) => {
  if (!info) {
    w.u8(0);
    return;
  }

  w.u8(1);
  w.string(info.sourceMapUrl ?? '');
  w.uint(info.sources.length);
  for (const source of info.sources) {
    w.string(source.url);
    w.string(source.resolvedPath);
  }
};

const readFileInfo = (r: BinaryReader): ICompiledFileInfo | undefined => {
  if (r.u8() === 0) {
    return undefined;
  }

  const sourceMapUrl = r.string() || undefined;
  const sources: IDiscoveredSource[] = [];
  for (let i = r.uint(); i > 0; i--) {
    sources.push({ url: r.string(), resolvedPath: r.string() });
  }
  return { sourceMapUrl, sources };
};

/** Serializes the cache state for the given key. Exported for testing. */
export const serializeCacheState = (key: string, state: CacheState) => {
  const w = new BinaryWriter();
  w.f64(magic);
  w.u8(formatVersion);
  w.string(key);
  CacheTree.write(w, state, (w, d) => GlobCached.write(w, d, writeFileInfo));
  return w.finish();
};

/**
 * Deserializes cache state, returning undefined if it's not valid for the
 * key. Exported for testing.
 */
export const deserializeCacheState = (key: string, data: Buffer): CacheState | undefined => {
  const r = new BinaryReader(data);
  if (r.f64() !== magic || r.u8() !== formatVersion || r.string() !== key) {
    return undefined;
  }

  return CacheTree.read(r, r => GlobCached.read(r, readFileInfo));
};

/**
 * Persistent cache for the breakpoint predictor. Each glob is stored in its
 * own compact binary file, so that launch configs with different outFiles
 * don't overwrite each other's state and no single large string is needed
 * to read or write the cache.
 */
@injectable()
export class BreakpointPredictorCachedState
  implements ISearchStateCache<ICompiledFileInfo | undefined>
{
  private readonly dir?: string;
  private readonly loaded = new Map<string, Promise<CacheState | undefined>>();
  private readonly writes = new Map<string, { pending?: CacheState; done: Promise<void> }>();
  private didCleanup = false;

  constructor(
    @inject(AnyLaunchConfiguration) launchConfig: AnyLaunchConfiguration,
    @inject(ILogger) private readonly logger: ILogger,
  ) {
    if (launchConfig.__workspaceCachePath) {
      this.dir = path.join(launchConfig.__workspaceCachePath, cacheDirName);
    }
  }

  /** Directory where the cache is stored, if any. */
  public get location() {
    return this.dir;
  }

  /** @inheritdoc */
  public load(key: string): Promise<CacheState | undefined> {
    let value = this.loaded.get(key);
    if (!value) {
      value = this.read(key);
      this.loaded.set(key, value);
    }

    return value;
  }

  /** @inheritdoc */
  public store(key: string, state: CacheState) {
    this.loaded.set(key, Promise.resolve(state));
    if (!this.dir) {
      return;
    }

    // coalesce writes, so we only have one in flight per key
    const existing = this.writes.get(key);
    if (existing) {
      existing.pending = state;
      return;
    }

    const entry: { pending?: CacheState; done: Promise<void> } = { done: Promise.resolve() };
    this.writes.set(key, entry);
    entry.done = (async () => {
      let next: CacheState | undefined = state;
      while (next) {
        entry.pending = undefined;
        try {
          await this.write(key, next);
        } catch (error) {
          this.logger.warn(LogTag.RuntimeException, 'Error saving sourcemap cache', { error });
        }
        next = entry.pending;
      }
      this.writes.delete(key);
    })();
  }

  /** Waits for all pending writes to finish. */
  public async flush() {
    await Promise.all([...this.writes.values()].map(w => w.done));
  }

  private filePath(key: string) {
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 24);
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    return path.join(this.dir!, `${hash}.bin`);
  }

  private async read(key: string) {
    if (!this.dir) {
      return undefined;
    }

    const file = this.filePath(key);
    let data: Buffer;
    try {
      data = await fs.readFile(file);
    } catch {
      return undefined;
    }

    // bump the mtime so that caches that are used but unchanged don't get cleaned up
    const now = new Date();
    fs.utimes(file, now, now).catch(() => undefined);

    try {
      return deserializeCacheState(key, data);
    } catch (error) {
      this.logger.warn(LogTag.RuntimeException, 'Error reading sourcemap cache', { error });
      return undefined;
    }
  }

  private async write(key: string, state: CacheState) {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const dir = this.dir!;
    const target = this.filePath(key);
    const tmp = `${target}.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(tmp, serializeCacheState(key, state));
    try {
      await fs.rename(tmp, target);
    } catch (e) {
      // the rename can fail on Windows if another session is concurrently
      // reading or writing the file. That's fine, it'll have the same data.
      await fs.rm(tmp, { force: true });
      throw e;
    }

    if (!this.didCleanup) {
      this.didCleanup = true;
      await this.cleanup(dir);
    }
  }

  /** Removes the legacy cache file and cache files that weren't used in a while. */
  private async cleanup(dir: string) {
    await fs.rm(path.join(dir, '..', legacyCacheFileName), { force: true });
    const now = Date.now();
    for (const file of await fs.readdir(dir)) {
      const fpath = path.join(dir, file);
      const stat = await fs.stat(fpath).catch(() => undefined);
      if (stat && now - stat.mtimeMs > maxCacheFileAge) {
        await fs.rm(fpath, { force: true });
      }
    }
  }
}
