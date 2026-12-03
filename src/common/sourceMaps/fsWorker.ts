/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { parentPort, workerData } from 'worker_threads';
import { skimCompiledFileSync, skimSourceMapFileSync } from './sourceMapSkim';

/**
 * Worker that does synchronous filesystem work for the {@link FsWorkerPool}.
 * Async fs operations go through libuv's threadpool, which has only 4
 * threads shared by the whole process, and in Electron they also have a
 * high main-thread cost. Running synchronous operations on several workers
 * is faster and keeps the main thread free.
 */

export const fsWorkerMarker = 'js-debug-fs-worker';

export type FsWorkerRequest =
  | { op: 'skimCompiledFile'; path: string }
  | { op: 'skimSourceMapFile'; path: string };

export interface IFsWorkerResults {
  skimCompiledFile: ReturnType<typeof skimCompiledFileSync>;
  skimSourceMapFile: ReturnType<typeof skimSourceMapFileSync>;
}

export type FsWorkerResponse = { id: number; result: unknown } | { id: number; error: string };

const handle = (req: FsWorkerRequest): unknown => {
  switch (req.op) {
    case 'skimCompiledFile':
      return skimCompiledFileSync(req.path);
    case 'skimSourceMapFile':
      return skimSourceMapFileSync(req.path);
  }
};

if (workerData === fsWorkerMarker) {
  parentPort?.on('message', (batch: { id: number; req: FsWorkerRequest }[]) => {
    const responses: FsWorkerResponse[] = [];
    for (const { id, req } of batch) {
      try {
        responses.push({ id, result: handle(req) });
      } catch (e) {
        responses.push({ id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    parentPort?.postMessage(responses);
  });
}
