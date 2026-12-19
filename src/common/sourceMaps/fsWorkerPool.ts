/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { existsSync } from 'fs';
import * as os from 'os';
import { join } from 'path';
import { Worker } from 'worker_threads';
import { RecentMemo } from '../recentMemo';
import { fsWorkerMarker, FsWorkerRequest, FsWorkerResponse, IFsWorkerResults } from './fsWorker';
import {
  CompiledFileSourceMap,
  ISkimmedSourceMap,
  readSourceMappingUrl,
  skimCompiledFile,
  skimSourceMapFile,
} from './sourceMapSkim';

const idleTimeout = 5_000;

interface IPending {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

interface IWorkerEntry {
  worker: Worker;
  outstanding: number;
}

/**
 * Process-wide pool of workers that do synchronous filesystem work in
 * parallel, see `fsWorker.ts` for why. Requests made in the same tick are
 * batched into single messages to workers. Workers are created lazily and
 * shut down after a period of inactivity.
 */
export class FsWorkerPool {
  private static _instance?: FsWorkerPool;

  /** Gets the process-wide pool, or undefined if workers are unavailable. */
  public static get instance(): FsWorkerPool | undefined {
    if (FsWorkerPool._instance === undefined) {
      // .ts is for running in development/tests, where workers inherit the
      // TypeScript loader from the parent.
      const workerPath = [join(__dirname, 'fsWorker.js'), join(__dirname, 'fsWorker.ts')].find(
        existsSync,
      );
      FsWorkerPool._instance = new FsWorkerPool(
        workerPath,
        // availableParallelism was added in Node 18.14
        Math.min(8, Math.max(2, Math.floor((os.availableParallelism?.() ?? os.cpus().length) / 2))),
      );
    }

    return FsWorkerPool._instance.workerPath ? FsWorkerPool._instance : undefined;
  }

  private workers: IWorkerEntry[] = [];
  private readonly pending = new Map<number, IPending>();
  private queue: { id: number; req: FsWorkerRequest }[] = [];
  private flushScheduled = false;
  private idleTimer?: NodeJS.Timeout;
  private nextId = 0;

  constructor(private workerPath: string | undefined, private readonly size: number) {}

  /** Gets whether the pool is usable. */
  public get available() {
    return !!this.workerPath;
  }

  /**
   * Runs the request in a worker. Rejects if the operation fails, or if the
   * workers fail, in which case the pool is disabled.
   */
  public request<T extends FsWorkerRequest>(req: T): Promise<IFsWorkerResults[T['op']]> {
    if (!this.workerPath) {
      return Promise.reject(new Error('fs workers are unavailable'));
    }

    const id = this.nextId++;
    this.queue.push({ id, req });
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      setImmediate(() => this.flush());
    }

    return new Promise((resolve, reject) =>
      this.pending.set(id, { resolve: resolve as (r: unknown) => void, reject })
    );
  }

  private flush() {
    this.flushScheduled = false;
    const queue = this.queue;
    this.queue = [];
    if (!queue.length) {
      return;
    }

    let workers: IWorkerEntry[];
    try {
      workers = this.getWorkers();
    } catch (e) {
      this.fail(e instanceof Error ? e : new Error(String(e)));
      return;
    }

    // Distribute work to the least busy workers first
    workers.sort((a, b) => a.outstanding - b.outstanding);
    const perWorker = Math.ceil(queue.length / workers.length);
    for (let i = 0; i < workers.length && i * perWorker < queue.length; i++) {
      const batch = queue.slice(i * perWorker, (i + 1) * perWorker);
      const entry = workers[i];
      entry.outstanding += batch.length;
      entry.worker.ref();
      entry.worker.postMessage(batch);
    }
  }

  private getWorkers() {
    clearTimeout(this.idleTimer);
    while (this.workers.length < this.size) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const worker = new Worker(this.workerPath!, { workerData: fsWorkerMarker });
      const entry: IWorkerEntry = { worker, outstanding: 0 };
      worker.unref();
      worker.on('message', (responses: FsWorkerResponse[]) => this.onResponses(entry, responses));
      worker.on('error', err => this.fail(err));
      worker.on('exit', () => this.fail(new Error('fs worker exited unexpectedly')));
      this.workers.push(entry);
    }

    return this.workers;
  }

  private onResponses(entry: IWorkerEntry, responses: FsWorkerResponse[]) {
    entry.outstanding -= responses.length;
    if (entry.outstanding === 0) {
      entry.worker.unref();
    }

    for (const response of responses) {
      const pending = this.pending.get(response.id);
      this.pending.delete(response.id);
      if ('error' in response) {
        pending?.reject(new Error(response.error));
      } else {
        pending?.resolve(response.result);
      }
    }

    if (this.pending.size === 0) {
      this.scheduleIdle();
    }
  }

  private fail(error: Error) {
    this.workerPath = undefined;
    this.terminate();
    for (const { reject } of this.pending.values()) {
      reject(error);
    }
    this.pending.clear();
    this.queue = [];
  }

  private terminate() {
    clearTimeout(this.idleTimer);
    const workers = this.workers;
    this.workers = [];
    for (const { worker } of workers) {
      worker.removeAllListeners('exit');
      worker.removeAllListeners('error');
      worker.on('error', () => undefined);
      worker.terminate();
    }
  }

  private scheduleIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.terminate();
      }
    }, idleTimeout);
    this.idleTimer.unref();
  }
}

/**
 * Runs the function with the pool, falling back to `fallback` if workers
 * are unavailable or fail. Errors from the operation itself are rethrown.
 */
async function withPool<T>(fn: (pool: FsWorkerPool) => Promise<T>, fallback: () => Promise<T>) {
  let pool: FsWorkerPool | undefined;
  try {
    pool = FsWorkerPool.instance;
  } catch {
    // fall back
  }

  if (pool) {
    try {
      return await fn(pool);
    } catch (e) {
      if (pool.available) {
        throw e;
      }
    }
  }

  return fallback();
}

/**
 * Recent skim results, shared between concurrent searches, such as those in
 * the sessions of a compound launch config. Keyed by path and a cache key
 * that changes when the file does.
 */
const recentCompiledSkims = new RecentMemo<CompiledFileSourceMap | undefined>(10_000);
const recentSourceMapSkims = new RecentMemo<ISkimmedSourceMap | undefined>(10_000);

/**
 * {@link skimCompiledFile}, run in a worker if possible. If a `cacheKey` is
 * given, results are shared with other recent calls for the same file.
 */
export const skimCompiledFileInWorker = (
  path: string,
  cacheKey?: string | number,
): Promise<CompiledFileSourceMap | undefined> => {
  const run = () =>
    withPool(
      pool =>
        pool.request({ op: 'skimCompiledFile', path }).then(r =>
          r?.inline ? { ...r, readUrl: () => readSourceMappingUrl(path) } : r
        ),
      () => skimCompiledFile(path),
    );

  return cacheKey === undefined ? run() : recentCompiledSkims.get(`${path}\0${cacheKey}`, run);
};

/**
 * {@link skimSourceMapFile}, run in a worker if possible. If a `cacheKey` is
 * given, results are shared with other recent calls for the same file.
 */
export const skimSourceMapFileInWorker = (
  path: string,
  cacheKey?: string | number,
): Promise<ISkimmedSourceMap | undefined> => {
  const run = () =>
    withPool(
      pool => pool.request({ op: 'skimSourceMapFile', path }),
      () => skimSourceMapFile(path),
    );

  return cacheKey === undefined ? run() : recentSourceMapSkims.get(`${path}\0${cacheKey}`, run);
};
