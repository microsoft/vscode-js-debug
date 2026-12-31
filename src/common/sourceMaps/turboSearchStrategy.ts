/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { promises as fs } from 'fs';
import globStream from 'glob-stream';
import { inject, injectable } from 'inversify';
import { FileGlobList, IExplodedGlob } from '../fileGlobList';
import { ILogger, LogTag } from '../logging';
import { truthy } from '../objUtils';
import { fixDriveLetterAndSlashes } from '../pathUtils';
import { limitConcurrency } from '../promiseUtil';
import { CacheTree } from './cacheTree';
import { discoverSourceMap, ISearchStrategy, ISourcemapStreamOptions } from './sourceMapRepository';
import { IGlobCached, TurboGlobStream } from './turboGlobStream';

type CachedType<T> = CacheTree<IGlobCached<T>>;

/** Limit on concurrently processed files, to avoid EMFILE errors in large workspaces. */
const maxConcurrentFiles = 64;

/**
 * A search strategy that leverages knowledge about the cache to avoid
 */
@injectable()
export class TurboSearchStrategy implements ISearchStrategy {
  constructor(@inject(ILogger) protected readonly logger: ILogger) {}

  /**
   * @inheritdoc
   */
  public async streamAllChildren<T>(
    files: FileGlobList,
    onChild: (child: string) => T | Promise<T>,
  ): Promise<T[]> {
    const todo: (T | Promise<T>)[] = [];

    await this.globForFiles(
      files,
      value => todo.push(onChild(fixDriveLetterAndSlashes(value.path))),
    );

    // Type annotation is necessary for https://github.com/microsoft/TypeScript/issues/47144
    const results: (T | void)[] = await Promise.all(todo);
    return results.filter((t): t is T => t !== undefined);
  }

  /**
   * @inheritdoc
   */
  public async streamChildrenWithSourcemaps<T, R>(opts: ISourcemapStreamOptions<T, R>) {
    const todo: (Promise<R | undefined> | R)[] = [];

    await Promise.all(
      [...opts.files.explode()].map(async glob => {
        const key = JSON.stringify(glob);
        const searchState: CachedType<T | undefined> = (await opts.cache?.load(key))
          ?? CacheTree.root();
        const changed = await this._streamChildrenWithSourcemaps(searchState, opts, todo, glob);
        if ((CacheTree.prune(searchState) || changed) && opts.cache) {
          opts.cache.store(key, searchState);
        }
      }),
    );

    this.logger.info(LogTag.SourceMapParsing, `turboGlobStream search found ${todo.length} files`);

    const done = await Promise.all(todo);
    return done.filter(truthy);
  }

  /** Streams children for the glob, returning whether the cache was changed. */
  private async _streamChildrenWithSourcemaps<T, R>(
    cache: CachedType<T | undefined>,
    opts: ISourcemapStreamOptions<T, R>,
    results: (Promise<R | undefined> | R | undefined)[],
    glob: IExplodedGlob,
  ) {
    const tgs = new TurboGlobStream<T | undefined>({
      pattern: glob.pattern,
      ignore: glob.negations,
      cwd: glob.cwd,
      cache,
      fileProcessor: limitConcurrency(
        maxConcurrentFiles,
        (file, metadata) => discoverSourceMap(file, metadata).then(m => m && opts.processMap(m)),
      ),
    });

    tgs.onError(({ path, error }) => {
      this.logger.warn(LogTag.SourceMapParsing, 'Error parsing source map', {
        error,
        path,
      });
    });

    tgs.onFile(f =>
      f.data !== undefined
      && results.push(opts.onProcessedMap(f.data, { compiledPath: f.path, cacheKey: f.mtime }))
    );

    await tgs.done;
    return tgs.changed;
  }

  protected async globForFiles(files: FileGlobList, onFile: (file: globStream.Entry) => void) {
    await Promise.all(
      [...files.explode()].map(async glob => {
        // A brace alternative can name a folder that was not generated
        if (await isMissing(glob.cwd)) {
          return;
        }

        await new Promise<void>((resolve, reject) =>
          globStream(
            [
              glob.pattern,
              // Avoid reading asar files: electron patches in support for them, but
              // if we see an invalid one then it throws a synchronous error that
              // breaks glob. We don't care about asar's here, so just skip that:
              '!**/*.asar/**',
            ],
            {
              ignore: glob.negations,
              cwd: glob.cwd,
              // a brace alternative can name a file that only exists in some folders
              allowEmpty: true,
            },
          )
            .on('data', onFile)
            .on('end', resolve)
            .on('error', reject)
        );
      }),
    );
  }
}

const isMissing = (dir: string) =>
  fs.stat(dir).then(
    () => false,
    (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? true : Promise.reject(e)),
  );
