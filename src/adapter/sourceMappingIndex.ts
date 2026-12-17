/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { promises as fs } from 'fs';
import { inject, injectable } from 'inversify';
import micromatch from 'micromatch';
import { dirname, join, relative, sep } from 'path';
import toAbsGlob from 'to-absolute-glob';
import { IDisposable } from '../common/events';
import { IExplodedGlob } from '../common/fileGlobList';
import { FileChangeKind, IFileWatcher, IFileWatcherFactory } from '../common/fileWatcher';
import { fixDriveLetterAndSlashes, forceForwardSlashes } from '../common/pathUtils';
import { limitConcurrency } from '../common/promiseUtil';
import { ISourceMapMetadata } from '../common/sourceMaps/sourceMap';
import {
  caseNormalizedMap,
  getCaseSensitivePaths,
  lowerCaseInsensitivePath,
} from '../common/urlUtils';
import { ICompiledFileInfo } from './breakpointPredictorCache';

export type DiscoveredMetadata = Omit<ISourceMapMetadata, 'sourceMapUrl'> & {
  /** Sourcemap URL, or undefined if it's inline in the compiled file. */
  sourceMapUrl: string | undefined;
  sourceUrl: string;
  resolvedPath: string;
};

/**
 * Index of the sources that compiled files map to.
 */
export class SourceMappingIndex {
  private readonly bySource = caseNormalizedMap<Set<DiscoveredMetadata>>();
  private readonly byCompiled = caseNormalizedMap<DiscoveredMetadata[]>();

  /** Gets compiled files that have a sourcemap mapping to the source. */
  public get(sourcePath: string): ReadonlySet<DiscoveredMetadata> | undefined {
    return this.bySource.get(sourcePath);
  }

  /** Paths of all indexed compiled files. */
  public compiledPaths() {
    return this.byCompiled.keys();
  }

  /** Sets the information for a compiled file, replacing any existing. */
  public set(compiledPath: string, cacheKey: number, info: ICompiledFileInfo | undefined) {
    compiledPath = fixDriveLetterAndSlashes(compiledPath);
    this.delete(compiledPath);

    const entries: DiscoveredMetadata[] = [];
    for (const source of info?.sources ?? []) {
      const metadata = {
        compiledPath,
        cacheKey,
        sourceMapUrl: info?.sourceMapUrl,
        sourceUrl: source.url,
        resolvedPath: source.resolvedPath,
      };
      entries.push(metadata);

      let set = this.bySource.get(source.resolvedPath);
      if (!set) {
        set = new Set();
        this.bySource.set(source.resolvedPath, set);
      }
      set.add(metadata);
    }

    this.byCompiled.set(compiledPath, entries);
  }

  /** Removes the compiled file at the path, and any files beneath it. */
  public deleteUnder(path: string) {
    path = fixDriveLetterAndSlashes(path);
    this.delete(path);

    const prefix = lowerCaseInsensitivePath(path.endsWith(sep) ? path : path + sep);
    for (const compiledPath of [...this.byCompiled.keys()]) {
      if (lowerCaseInsensitivePath(compiledPath).startsWith(prefix)) {
        this.delete(compiledPath);
      }
    }
  }

  /** Removes the compiled file at the path, returning whether it existed. */
  public delete(compiledPath: string) {
    compiledPath = fixDriveLetterAndSlashes(compiledPath);
    const entries = this.byCompiled.get(compiledPath);
    if (!entries) {
      return false;
    }

    this.byCompiled.delete(compiledPath);
    for (const entry of entries) {
      const set = this.bySource.get(entry.resolvedPath);
      set?.delete(entry);
      if (set?.size === 0) {
        this.bySource.delete(entry.resolvedPath);
      }
    }

    return true;
  }
}

/** Creates and updates a {@link SourceMappingIndex}. */
export interface ISourceMappingProvider {
  /** Globs of the compiled files that are indexed. */
  readonly mappingGlobs: readonly IExplodedGlob[];
  /** Searches all globs to create a new index. Should not reject. */
  createIndex(): Promise<SourceMappingIndex>;
  /** Reads a compiled file that matches the globs. */
  readCompiledFile(path: string, mtime: number): Promise<ICompiledFileInfo | undefined>;
}

export interface IIndexResult {
  index: SourceMappingIndex;
  /**
   * Whether the index is kept up to date as files change. If false, the
   * caller should hold onto the index rather than asking for it again, since
   * each request requires a new search.
   */
  live: boolean;
}

/** More changes than this cause a full search rather than incremental updates. */
const maxIncrementalChanges = 1000;
/** Indexes are discarded after they're unused for this long. */
const idleTimeout = 15 * 60 * 1000;
const maxConcurrentReads = 64;
/** If the watcher reported changes this recently, wait for it to settle. */
const recentChangeWindow = 2000;
/** How long the watcher must be quiet to be considered settled. */
const settleTime = 150;
const maxSettleTime = 1000;

export interface IIndexRequest {
  /**
   * Paths of sources being looked up. Compiled files that map to them are
   * validated against the disk before returning.
   */
  sourcePaths: readonly string[];
  /**
   * If true and a source isn't found while files are changing, waits for the
   * watcher to report recent changes, in case it hasn't yet seen a compiled
   * file for the source that was just created.
   */
  awaitRecentChanges?: boolean;
}

/**
 * Process-wide store of source mapping indexes, shared between debug
 * sessions. Where the filesystem can be watched, indexes are kept up to date
 * by applying changes as files are modified, rather than searching all
 * compiled files again for each session. Otherwise, searches that are in
 * flight are still shared, such as those of sessions in a compound launch.
 */
@injectable()
export class SourceMappingIndexes implements IDisposable {
  private readonly entries = new Map<string, LiveIndex>();

  constructor(@inject(IFileWatcherFactory) private readonly watchers: IFileWatcherFactory) {}

  /**
   * Gets an index from the provider. The key must identify everything that
   * affects the index, so it can be shared.
   */
  public get(
    key: string,
    provider: ISourceMappingProvider,
    request: IIndexRequest,
  ): Promise<IIndexResult> {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = new LiveIndex(provider, this.watchers, () => this.entries.delete(key));
      this.entries.set(key, entry);
    }

    return entry.get(provider, request);
  }

  /** @inheritdoc */
  public dispose() {
    for (const entry of this.entries.values()) {
      entry.dispose();
    }
  }
}

interface IGlobMatcher {
  cwd: string;
  matches(relativePath: string): boolean;
  ignores(absolutePath: string): boolean;
}

/**
 * An index kept up to date by a file watcher. Providers aren't retained,
 * since they belong to debug sessions, which may end before the index does.
 * Each update uses the provider of the session that asked for it.
 */
class LiveIndex implements IDisposable {
  private readonly watchers: IFileWatcher[] = [];
  private readonly globs: IGlobMatcher[];
  private readonly roots: Set<string>;
  private changes = new Map<string, FileChangeKind>();
  private lastChangeAt = 0;
  private settling?: Promise<void>;
  private needsSearch = false;
  private live = true;
  private disposed = false;
  private current: Promise<SourceMappingIndex>;
  private idleTimer?: NodeJS.Timeout;

  constructor(
    provider: ISourceMappingProvider,
    watcherFactory: IFileWatcherFactory,
    private readonly onDispose: () => void,
  ) {
    const nocase = !getCaseSensitivePaths();
    this.globs = provider.mappingGlobs.map(g => {
      const ignore = g.negations.map(n =>
        micromatch.matcher(toAbsGlob(n, { cwd: g.cwd }), { nocase })
      );
      return {
        cwd: fixDriveLetterAndSlashes(g.cwd),
        matches: micromatch.matcher(g.pattern),
        ignores: path => ignore.some(i => i(forceForwardSlashes(path))),
      };
    });
    this.roots = new Set(this.globs.map(g => lowerCaseInsensitivePath(g.cwd)));

    // Watch before searching, so changes made during the search are seen.
    for (const root of new Set(this.globs.map(g => g.cwd))) {
      const watcher = watcherFactory.watch(root);
      if (!watcher) {
        this.live = false;
        break;
      }

      this.watchers.push(watcher);
      watcher.onDidChange(({ path, kind }) => {
        this.changes.set(path, kind);
        this.lastChangeAt = Date.now();
      });
      watcher.onDidFail(() => {
        // the index may now be missing changes, so search again before using it
        this.live = false;
        this.needsSearch = true;
      });
    }

    this.current = this.search(provider);
  }

  public async get(
    provider: ISourceMappingProvider,
    { sourcePaths, awaitRecentChanges }: IIndexRequest,
  ): Promise<IIndexResult> {
    this.touch();

    let index = await this.refresh(provider);
    if (!this.live) {
      return { index, live: false };
    }

    // Safety net in case the watcher missed changes to relevant files.
    for (const path of await this.findStale(index, sourcePaths)) {
      this.changes.set(path, FileChangeKind.Changed);
    }

    if (
      awaitRecentChanges
      && Date.now() - this.lastChangeAt < recentChangeWindow
      && sourcePaths.some(p => !index.get(p))
    ) {
      await this.settle();
    }

    index = await this.refresh(provider);
    return { index, live: this.live };
  }

  public dispose() {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.live = false;
    clearTimeout(this.idleTimer);
    this.watchers.forEach(w => w.dispose());
    this.onDispose();
  }

  private touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dispose(), idleTimeout);
    this.idleTimer.unref?.();
  }

  /** Waits until the watcher has been quiet for a moment. */
  private settle() {
    this.settling ??= (async () => {
      const start = Date.now();
      while (Date.now() - start < maxSettleTime) {
        const quietFor = Date.now() - this.lastChangeAt;
        if (quietFor >= settleTime) {
          break;
        }
        await new Promise(r => setTimeout(r, settleTime - quietFor));
      }
      this.settling = undefined;
    })();

    return this.settling;
  }

  /** Applies any pending changes to the index. */
  private refresh(provider: ISourceMappingProvider) {
    this.current = this.current.then(index => {
      if (this.needsSearch || this.changes.size > maxIncrementalChanges) {
        return this.search(provider);
      }

      return this.live && this.changes.size ? this.applyChanges(provider, index) : index;
    });

    return this.current;
  }

  private async search(provider: ISourceMappingProvider) {
    this.needsSearch = false;
    this.changes.clear();
    const index = await provider.createIndex();

    if (this.live) {
      for (const path of index.compiledPaths()) {
        if (!this.watchers.every(w => w.isWatched(path))) {
          this.live = false;
          break;
        }
      }
    }

    if (!this.live) {
      this.dispose();
    }

    return index;
  }

  private async applyChanges(
    provider: ISourceMappingProvider,
    index: SourceMappingIndex,
  ): Promise<SourceMappingIndex> {
    const changes = [...this.changes].map(([path, kind]) => {
      path = fixDriveLetterAndSlashes(path);
      // a sourcemap changing affects the compiled file next to it
      return path.endsWith('.map')
        ? { path: path.slice(0, -4), kind: FileChangeKind.Changed }
        : { path, kind };
    });
    this.changes = new Map();

    if (changes.some(c => this.roots.has(lowerCaseInsensitivePath(c.path)))) {
      return this.search(provider); // a watched directory itself changed
    }

    const stats = await Promise.all(
      changes.map(c =>
        c.kind === FileChangeKind.Deleted ? undefined : fs.stat(c.path).catch(() => undefined)
      ),
    );

    const toRead = new Map<string, number>();
    const createdDirs: string[] = [];
    changes.forEach(({ path, kind }, i) => {
      const stat = stats[i];
      if (!stat) {
        // could have been a file or a directory
        if (!index.delete(path)) {
          index.deleteUnder(path);
        }
      } else if (stat.isFile()) {
        index.delete(path);
        if (this.isIncluded(path)) {
          toRead.set(path, stat.mtimeMs);
        }
      } else if (stat.isDirectory() && kind === FileChangeKind.Created) {
        index.deleteUnder(path);
        createdDirs.push(path);
      }
    });

    // Watchers might not report the contents of directories that were moved
    // or copied in, so read them.
    try {
      for (const dir of createdDirs) {
        for (const file of await this.listFiles(dir)) {
          toRead.set(file.path, file.mtime);
        }
      }
    } catch {
      return this.search(provider);
    }

    const read = limitConcurrency(maxConcurrentReads, async (path: string, mtime: number) => {
      try {
        index.set(path, mtime, await provider.readCompiledFile(path, mtime));
      } catch {
        index.set(path, mtime, undefined);
      }
    });
    await Promise.all([...toRead].map(([path, mtime]) => read(path, mtime)));

    return index;
  }

  /** Finds compiled files for the sources whose mtime doesn't match the index. */
  private async findStale(index: SourceMappingIndex, sourcePaths: readonly string[]) {
    const compiled = new Map<string, number>();
    for (const sourcePath of sourcePaths) {
      for (const metadata of index.get(sourcePath) ?? []) {
        compiled.set(metadata.compiledPath, metadata.cacheKey as number);
      }
    }

    const stale: string[] = [];
    await Promise.all(
      [...compiled].map(async ([path, mtime]) => {
        try {
          if ((await fs.stat(path)).mtimeMs !== mtime) {
            stale.push(path);
          }
        } catch {
          stale.push(path);
        }
      }),
    );

    return stale;
  }

  private isIncluded(path: string) {
    return this.globs.some(g => {
      const rel = relative(g.cwd, path);
      if (!rel || rel.startsWith('..') || rel.split(sep).some(s => s.startsWith('.'))) {
        return false;
      }

      return g.matches(forceForwardSlashes(rel)) && !this.isIgnored(g, path);
    });
  }

  /**
   * Gets whether the path or any directory containing it is ignored. Full
   * searches don't descend into ignored directories, so check those too.
   */
  private isIgnored(glob: IGlobMatcher, path: string) {
    for (let p = path; p.length > glob.cwd.length; p = dirname(p)) {
      if (glob.ignores(p)) {
        return true;
      }
    }
    return false;
  }

  private async listFiles(directory: string) {
    const files: { path: string; mtime: number }[] = [];
    const visit = async (dir: string) => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!this.globs.every(g => this.isIgnored(g, path))) {
            await visit(path);
          }
        } else if (entry.isFile() && this.isIncluded(path)) {
          files.push({ path, mtime: (await fs.stat(path)).mtimeMs });
        }
      }
    };

    await visit(directory);
    return files;
  }
}
