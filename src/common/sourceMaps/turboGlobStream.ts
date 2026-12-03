/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { Dirent, promises as fs, Stats } from 'fs';
import micromatch from 'micromatch';
import { isAbsolute, relative, sep } from 'path';
import toAbsGlob from 'to-absolute-glob';
import { BinaryReader, BinaryWriter } from '../binaryEncoding';
import { EventEmitter } from '../events';
import { memoize } from '../objUtils';
import { forceForwardSlashes } from '../pathUtils';
import { CacheTree } from './cacheTree';

interface IParsedMinimatch {
  tokens: MinimatchToken[];
}

type MinimatchToken =
  | { type: 'bos'; value: string; output: string }
  | { type: 'star'; value: string; output: string }
  | { type: 'text'; value: 'string'; output: string }
  | { type: 'slash'; value: '/'; output: string }
  | { type: 'globstar'; value: string; output: string };

type PatternElem = string | RegExp;

interface ITokensContext {
  elements: PatternElem[];
  /** Bitmask of token indices each node was visited with. */
  seen: Map<CacheTree<unknown>, number>;
}

export type FileProcessorFn<T> = (
  path: string,
  metadata: { siblings: readonly string[]; mtime: number },
) => Promise<T>;

export interface ITurboGlobStreamOptions<E> {
  /** Glob patterns */
  pattern: string;
  /** Glob ignores */
  ignore: readonly string[];
  /** Glob cwd */
  cwd: string;
  /** Filters for child paths who should be processed and emitted. */
  filter?: (path: string, previousData?: E) => boolean;
  /** Cache state, will be updated. */
  cache: CacheTree<IGlobCached<E>>;
  /** File to transform a path into extracted data emitted on onFile */
  fileProcessor: FileProcessorFn<E>;
}

const forwardSlashRe = /\//g;

type IStatLike = Pick<Stats, 'mtimeMs' | 'isFile' | 'isDirectory'>;

/**
 * A smart, cachable glob-stream-like implementation. Caches tree info in its
 * `CacheTree` and takes an extractor to pull and cache data from files.
 */
export class TurboGlobStream<E> {
  /** Promise that resolves once globbing is done */
  public readonly done: Promise<void>;

  private readonly stats = new Map<CacheTree<IGlobCached<E>>, Promise<IStatLike>>();
  private readonly readdir = memoize((path: string) => fs.readdir(path, { withFileTypes: true }));
  private readonly alreadyProcessedFiles = new Set<CacheTree<IGlobCached<E>>>();

  private readonly filter?: (path: string, previousData?: E) => boolean;
  private readonly ignore: ((path: string) => boolean)[];
  private readonly processor: FileProcessorFn<E>;
  private readonly fileEmitter = new EventEmitter<IGlobFile<E>>();
  public readonly onFile = this.fileEmitter.event;
  private readonly errorEmitter = new EventEmitter<{ path: string; error: Error }>();
  public readonly onError = this.errorEmitter.event;

  /**
   * Gets whether the cache was modified during the glob. Does not include
   * removals that happen in {@link CacheTree.prune}.
   */
  public changed = false;

  constructor(opts: ITurboGlobStreamOptions<E>) {
    this.processor = opts.fileProcessor;
    this.filter = opts.filter;

    // ignore will get matched against the full file path, so ensure it's absolute
    this.ignore = opts.ignore.map(i =>
      micromatch.matcher(toAbsGlob(forceForwardSlashes(i), { cwd: opts.cwd }))
    );

    // pattern is parsed and then built on the cwd, so ensure it's relative
    const pattern = isAbsolute(opts.pattern) ? relative(opts.cwd, opts.pattern) : opts.pattern;

    const match = micromatch.parse(forceForwardSlashes(pattern), {
      ignore: opts.ignore,
      cwd: opts.cwd,
      // Expand braces into multiple regexes, since dealing with them is tricky
      // This isn't on DT, so the cast is necesssary
      expand: true,
    } as micromatch.Options) as IParsedMinimatch[];

    const cwdEntry = CacheTree.getPath(opts.cache, opts.cwd);
    this.done = Promise.all(
      match.map(m => {
        const tokens: PatternElem[] = [];
        // start at 1, since 0 is 'bos'
        for (let i = 1; i < m.tokens.length;) {
          let nextSlash = i + 1;
          while (nextSlash < m.tokens.length && m.tokens[nextSlash].type !== 'slash') {
            nextSlash++;
          }

          const first = m.tokens[i];
          if (first.type === 'globstar') {
            tokens.push('**');
          } else if (nextSlash === i + 1 && first.type === 'text') {
            tokens.push(first.value);
          } else {
            tokens.push(
              new RegExp(
                '^'
                  + m.tokens
                    .slice(i, nextSlash)
                    .map(t => t.output || t.value)
                    .join('')
                  + '$',
              ),
            );
          }

          i = nextSlash + 1;
        }

        // base case of starting with a **, normally handled by `getDirectoryReadDescends`
        const depths = tokens[0] === '**' ? [0, 1] : [0];
        const ctx: ITokensContext = { elements: tokens, seen: new Map() };
        return Promise.all(depths.map(d => this.readSomething(ctx, d, opts.cwd, [], cwdEntry)));
      }),
    ).then(() => undefined);
  }

  /**
   * Entrypoint for reading a new entry. Does a stat and, based on mtime,
   * either pulls cached info or handles the file/directory.
   */
  private async readSomething(
    ctx: ITokensContext,
    ti: number,
    path: string,
    siblings: readonly string[],
    cache: CacheTree<IGlobCached<E>>,
  ) {
    // Skip already processed files, since we might see them twice during glob stars.
    if (this.alreadyProcessedFiles.has(cache)) {
      return;
    }

    // Skip generic paths (we don't know if it's a file or not at this point)
    // if we already visited that with the same token index state. Patterns
    // with more than 31 segments are unheard of, but just don't dedupe them.
    if (ti < 31) {
      const seen = ctx.seen.get(cache) || 0;
      if (seen & (1 << ti)) {
        return;
      }
      ctx.seen.set(cache, seen | (1 << ti));
    }

    let stat: IStatLike;
    try {
      stat = await this.stat(path, cache);
    } catch (error) {
      this.errorEmitter.fire({ path, error });
      return;
    }

    // ...and double check since we might have gotten the file while stat() happened
    if (this.alreadyProcessedFiles.has(cache)) {
      return;
    }

    const cd = cache.data;
    if (cd && stat.mtimeMs === cd.mtime) {
      // if the mtime of a directory is the same, there are have been no direct
      // children added or removed.
      if (cd.type === CachedType.Directory) {
        const todo: unknown[] = [];
        const siblings: string[] = [];
        for (const name in cache.children) {
          if (cache.children[name].data?.type !== CachedType.Directory) {
            siblings.push(name);
          }
        }

        for (const name in cache.children) {
          const child = cache.children[name];
          // for cached objects with a type, recurse normally. For ones without,
          // try to stat them first (may have been interrupted before they were finished)
          todo.push(
            child.data !== undefined
              ? this.handleDirectoryEntry(
                ctx,
                ti,
                path,
                { name, type: child.data.type },
                siblings,
                cache,
              )
              : this.stat(path + '/' + name, child).then(
                stat =>
                  this.handleDirectoryEntry(
                    ctx,
                    ti,
                    path,
                    { name, type: stat.isFile() ? CachedType.File : CachedType.Directory },
                    siblings,
                    cache,
                  ),
                () => undefined,
              ),
          );
        }
        await Promise.all(todo);
      } else if (cd.type === CachedType.File) {
        this.alreadyProcessedFiles.add(cache);
        this.fileEmitter.fire({
          path: this.toPlatformPath(path),
          mtime: cd.mtime,
          data: cd.extracted,
        });
      }
      return;
    }

    // handleDir/handleFile will update cache.data once they have enough info
    if (stat.isDirectory()) {
      await this.handleDir(ctx, ti, stat.mtimeMs, path, cache);
    } else {
      this.alreadyProcessedFiles.add(cache);
      await this.handleFile(stat.mtimeMs, path, siblings, cache);
    }
  }

  private stat(path: string, node: CacheTree<IGlobCached<E>>) {
    let stat = this.stats.get(node);
    if (!stat) {
      stat = fs.lstat(path);
      this.stats.set(node, stat);
    }
    return stat;
  }

  private applyFilterToFile(name: string, path: string, parentCache: CacheTree<IGlobCached<E>>) {
    const child = parentCache.children[name];
    if (this.alreadyProcessedFiles.has(child)) {
      return false;
    }

    if (!this.filter) {
      return true;
    }

    const data = child.data?.type === CachedType.File ? child.data.extracted : undefined;
    CacheTree.touch(child);

    return this.filter(path, data);
  }

  /**
   * Called to recurse on a directory entry.
   * @param path Path of the directory containing `dirent`
   * @param cache Cache tree node of the directory containing `dirent`
   */
  private handleDirectoryEntry(
    ctx: ITokensContext,
    ti: number,
    path: string,
    dirent: { name: string; type: CachedType },
    siblings: readonly string[],
    cache: CacheTree<IGlobCached<E>>,
  ): unknown {
    const nextPath = path + '/' + dirent.name;
    const descends = this.getDirectoryReadDescends(ctx, ti, path, dirent);
    if (descends === undefined) {
      return;
    }

    // note: intentionally making the child before the filter check, so it
    // exists in the tree even if this current glob filters it out
    if (!this.changed && !Object.prototype.hasOwnProperty.call(cache.children, dirent.name)) {
      this.changed = true;
    }
    const nextChild = CacheTree.getOrMakeChild(cache, dirent.name);
    if (dirent.type === CachedType.File && !this.applyFilterToFile(dirent.name, nextPath, cache)) {
      return;
    }

    if (typeof descends === 'number') {
      return this.readSomething(ctx, ti + descends, nextPath, siblings, nextChild);
    } else {
      return Promise.all(
        descends.map(d => this.readSomething(ctx, ti + d, nextPath, siblings, nextChild)),
      );
    }
  }

  /**
   * Called for a directory entry. If the item should be processed, returns
   * how far to advance `ti` in the subsequent `readSomething`. If it should
   * not be processed, returns undefined.
   * @param path Path of the directory containing `dirent`
   */
  private getDirectoryReadDescends(
    ctx: ITokensContext,
    ti: number,
    path: string,
    dirent: { name: string; type: CachedType },
  ): undefined | number | number[] {
    const nextPath = path + '/' + dirent.name;
    if (this.ignore.some(i => i(nextPath))) {
      return;
    }

    const isTerminal = ti === ctx.elements.length - 1;
    const token = ctx.elements[ti];

    if (token === '**') {
      // files never match ** if there's more to read
      if (dirent.type === CachedType.File) {
        return isTerminal ? 0 : this.getDirectoryReadDescends(ctx, ti + 1, path, dirent);
      }

      if (isTerminal) {
        return 0;
      }

      // A ** is a classic regex branch. Fortunately due to caching we don't
      // do any extra filesystem operations, but we do need to recurse twice...
      return [0, 1];
    }

    if ((token instanceof RegExp && token.test(dirent.name)) || token === dirent.name) {
      // directories cannot be the terminal match, and files must be
      if (dirent.type === CachedType.Directory ? !isTerminal : isTerminal) {
        return 1;
      }
    }
  }

  private async handleFile(
    mtime: number,
    path: string,
    siblings: readonly string[],
    cache: CacheTree<IGlobCached<E>>,
  ) {
    const platformPath = this.toPlatformPath(path);
    let extracted: E;
    try {
      extracted = await this.processor(platformPath, { siblings, mtime });
    } catch (error) {
      this.errorEmitter.fire({ path: platformPath, error });
      return;
    }

    cache.data = { type: CachedType.File, mtime, extracted };
    this.changed = true;
    this.fileEmitter.fire({ path: platformPath, mtime, data: extracted });
  }

  private toPlatformPath(path: string) {
    return sep === '/' ? path : path.replace(forwardSlashRe, sep);
  }

  private async handleDir(
    ctx: ITokensContext,
    ti: number,
    mtime: number,
    path: string,
    cache: CacheTree<IGlobCached<E>>,
  ) {
    let files: Dirent[];
    try {
      files = await this.readdir(path);
    } catch (error) {
      this.errorEmitter.fire({ path, error });
      return;
    }

    const todo: unknown[] = [];
    const siblings = files.filter(f => f.isFile()).map(f => f.name);
    for (const file of files) {
      if (file.name.startsWith('.')) {
        continue;
      }

      let type: CachedType;
      if (file.isDirectory()) {
        type = CachedType.Directory;
      } else if (file.isFile()) {
        type = CachedType.File;
      } else {
        continue;
      }

      todo.push(
        this.handleDirectoryEntry(ctx, ti, path, { name: file.name, type }, siblings, cache),
      );
    }

    await Promise.all(todo);
    cache.data = { type: CachedType.Directory, mtime };
    this.changed = true;
  }
}

/** A file emitted from the {@link TurboGlobStream} */
export interface IGlobFile<E> {
  /** Platform path of the file. */
  path: string;
  /** mtime of the file. */
  mtime: number;
  /** Data extracted from the file, possibly cached. */
  data: E;
}

export type IGlobCached<TFileData> =
  | {
    type: CachedType.Directory;
    mtime: number;
  }
  | {
    type: CachedType.File;
    mtime: number;
    extracted: TFileData;
  };

export const enum CachedType {
  Directory,
  File,
}

const enum GlobCachedTag {
  None,
  Directory,
  FileWithoutData,
  FileWithData,
}

export namespace GlobCached {
  /** Writes a cache entry to the binary writer. */
  export function write<T>(
    w: BinaryWriter,
    value: IGlobCached<T> | undefined,
    writeData: (w: BinaryWriter, data: T) => void,
  ) {
    if (!value) {
      w.u8(GlobCachedTag.None);
    } else if (value.type === CachedType.Directory) {
      w.u8(GlobCachedTag.Directory);
      w.f64(value.mtime);
    } else if (value.extracted === undefined) {
      w.u8(GlobCachedTag.FileWithoutData);
      w.f64(value.mtime);
    } else {
      w.u8(GlobCachedTag.FileWithData);
      w.f64(value.mtime);
      writeData(w, value.extracted);
    }
  }

  /** Reads a cache entry written with {@link write}. */
  export function read<T>(
    r: BinaryReader,
    readData: (r: BinaryReader) => T,
  ): IGlobCached<T | undefined> | undefined {
    const tag = r.u8();
    switch (tag) {
      case GlobCachedTag.None:
        return undefined;
      case GlobCachedTag.Directory:
        return { type: CachedType.Directory, mtime: r.f64() };
      case GlobCachedTag.FileWithoutData:
        return { type: CachedType.File, mtime: r.f64(), extracted: undefined };
      case GlobCachedTag.FileWithData:
        return { type: CachedType.File, mtime: r.f64(), extracted: readData(r) };
      default:
        throw new Error(`Unknown glob cache tag ${tag}`);
    }
  }
}
