/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

/**
 * Benchmark for the breakpoint predictor. Runs the real predictor stack
 * against a workspace on disk, e.g.:
 *
 *   npx tsx src/test/perf/bpPredictor.perf.ts --root ../vscode --mode cold
 *   npx tsx src/test/perf/bpPredictor.perf.ts --root ../vscode --mode warm
 *
 * `cold` deletes any existing cache before running, `warm` reuses the cache
 * written by a previous run. Each invocation should be a fresh process.
 */

import 'reflect-metadata';

import { promises as fsPromises, readdirSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { parseArgs } from 'util';
import {
  BreakpointPredictorCachedState,
  BreakpointsPredictor,
  GlobalBreakpointSearch,
} from '../../adapter/breakpointPredictor';
import { BasicResourceProvider } from '../../adapter/resourceProvider/basicResourceProvider';
import { OutFiles } from '../../common/fileGlobList';
import { LocalFsUtils } from '../../common/fsUtils';
import { Logger } from '../../common/logging/logger';
import {
  CachingSourceMapFactory,
  SourceMapFactory,
} from '../../common/sourceMaps/sourceMapFactory';
import { TurboSearchStrategy } from '../../common/sourceMaps/turboSearchStrategy';
import { AnyLaunchConfiguration, defaultSourceMapPathOverrides } from '../../configuration';
import Dap from '../../dap/api';
import { NodeSourcePathResolver } from '../../targets/node/nodeSourcePathResolver';

const { values: args } = parseArgs({
  options: {
    root: { type: 'string', default: path.resolve(__dirname, '../../../../vscode') },
    outFiles: { type: 'string', multiple: true },
    cacheDir: { type: 'string', default: path.join(tmpdir(), 'js-debug-bp-perf') },
    mode: { type: 'string', default: 'cold' },
    source: { type: 'string', default: 'src/vs/base/common/strings.ts' },
  },
});

const root = path.resolve(args.root!);
const outFiles = (args.outFiles ?? ['${workspaceFolder}/out/**/*.js']).map(o =>
  o.replace('${workspaceFolder}', root)
);
const cacheDir = path.resolve(args.cacheDir!);

if (args.mode === 'cold') {
  rmSync(cacheDir, { recursive: true, force: true });
}

const launchConfig = {
  rootPath: root,
  outFiles,
  __workspaceCachePath: cacheDir,
} as Partial<AnyLaunchConfiguration> as AnyLaunchConfiguration;

class TrackedCachedState extends BreakpointPredictorCachedState<unknown> {
  public stored?: Promise<void>;
  public override store(value: unknown) {
    this.stored = super.store(value);
    return this.stored;
  }
}

const logger = Logger.null;
const fsUtils = new LocalFsUtils(fsPromises);
const resolver = new NodeSourcePathResolver(fsUtils, undefined, {
  workspaceFolder: root,
  basePath: root,
  resolveSourceMapLocations: [`${root}/**`, '!**/node_modules/**'],
  sourceMapOverrides: defaultSourceMapPathOverrides(root),
  remoteRoot: null,
  localRoot: null,
}, logger);

const dap = { output: () => undefined } as unknown as Dap.Api;
const rootFactory = new CachingSourceMapFactory(resolver, dap, logger);
const smFactory = new SourceMapFactory(rootFactory, new BasicResourceProvider(fsPromises));
const outFilesList = new OutFiles(launchConfig);
const cachedState = new TrackedCachedState(launchConfig);
const search = new GlobalBreakpointSearch(
  outFilesList,
  new TurboSearchStrategy(logger),
  logger,
  smFactory,
  resolver,
  cachedState,
);
const predictor = new BreakpointsPredictor(search, outFilesList, logger, smFactory);

const fmtMb = (n: number) => `${(n / 1024 / 1024).toFixed(1)}MB`;

async function main() {
  let peakHeap = 0;
  let peakRss = 0;
  const sample = () => {
    const m = process.memoryUsage();
    peakHeap = Math.max(peakHeap, m.heapUsed);
    peakRss = Math.max(peakRss, m.rss);
  };
  const sampler = setInterval(sample, 5);

  const source = path.resolve(root, args.source!);
  const t0 = performance.now();
  const metadata = await predictor.getPredictionForSource(source);
  const t1 = performance.now();
  await predictor.predictBreakpoints({
    source: { path: source },
    breakpoints: [{ line: 12 }, { line: 28 }],
  });
  const t2 = performance.now();
  await cachedState.stored;
  const t3 = performance.now();

  clearInterval(sampler);
  sample();

  let cache = 'none';
  try {
    cache = readdirSync(cacheDir)
      .map(f => `${f}=${fmtMb(statSync(path.join(cacheDir, f)).size)}`)
      .join(',');
  } catch {
    // ignored
  }

  const result = {
    mode: args.mode,
    mappingMs: Math.round(t1 - t0),
    predictMs: Math.round(t2 - t1),
    storeMs: Math.round(t3 - t2),
    matched: metadata?.size ?? 0,
    predicted: predictor.predictedResolvedLocations({
      absolutePath: source,
      lineNumber: 12,
      columnNumber: 1,
    }).length,
    peakHeap: fmtMb(peakHeap),
    peakRss: fmtMb(peakRss),
    cache,
  };

  console.log(JSON.stringify(result));
  process.exit(0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
