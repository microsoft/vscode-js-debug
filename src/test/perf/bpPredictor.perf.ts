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
 * written by a previous run. Pass `--runs N` to run N fresh processes and
 * report the median of each metric.
 *
 * --repeat additionally times a second session started in the same process
 * after the first, like a child session or the next launch in the same window.
 * --touch N bumps the mtime of N compiled files in between, like a rebuild
 * after an edit, and --noWatch disables file watching.
 */

import 'reflect-metadata';

import { execFileSync } from 'child_process';
import {
  promises as fsPromises,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import * as inspector from 'inspector';
import { tmpdir } from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { parseArgs } from 'util';
import { BreakpointsPredictor, GlobalBreakpointSearch } from '../../adapter/breakpointPredictor';
import { BreakpointPredictorCachedState } from '../../adapter/breakpointPredictorCache';
import { BasicResourceProvider } from '../../adapter/resourceProvider/basicResourceProvider';
import { SourceMappingIndexes } from '../../adapter/sourceMappingIndex';
import { OutFiles } from '../../common/fileGlobList';
import { NodeFileWatcherFactory } from '../../common/fileWatcher';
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
    runs: { type: 'string' },
    profile: { type: 'string' },
    sessions: { type: 'string' },
    repeat: { type: 'boolean' },
    touch: { type: 'string' },
    noWatch: { type: 'boolean' },
  },
});

if (args.runs) {
  const results: Record<string, number | string>[] = [];
  const childArgs = process.argv.slice(2).filter((a, i, arr) =>
    a !== '--runs' && arr[i - 1] !== '--runs'
  );
  for (let i = 0; i < Number(args.runs); i++) {
    if (args.mode === 'warm' && i === 0) {
      // make sure the cache is populated
      execFileSync(process.execPath, [
        ...process.execArgv,
        __filename,
        ...childArgs,
        '--mode',
        'warm',
      ]);
    }
    const out = execFileSync(process.execPath, [...process.execArgv, __filename, ...childArgs]);
    results.push(JSON.parse(out.toString().trim().split('\n').pop()!));
  }
  const median: Record<string, number | string> = { mode: args.mode!, runs: results.length };
  for (const key of Object.keys(results[0])) {
    const values = results.map(r => r[key]);
    if (typeof values[0] === 'number') {
      const sorted = (values as number[]).sort((a, b) => a - b);
      median[key] = sorted[Math.floor(sorted.length / 2)];
    } else if (key !== 'mode') {
      const sorted = values.map(v => parseFloat(v as string)).sort((a, b) => a - b);
      median[key] = `${sorted[Math.floor(sorted.length / 2)]}MB`;
    }
  }
  console.log(JSON.stringify(median));
  process.exit(0);
}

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

const logger = Logger.null;
const indexes = new SourceMappingIndexes(
  args.noWatch ? { watch: () => undefined } : new NodeFileWatcherFactory(),
);

/** Creates an independent predictor stack, like a top-level debug session would have. */
const createSession = () => {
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
  const cachedState = new BreakpointPredictorCachedState(launchConfig, logger);
  const search = new GlobalBreakpointSearch(
    outFilesList,
    new TurboSearchStrategy(logger),
    logger,
    smFactory,
    resolver,
    cachedState,
    indexes,
  );
  const predictor = new BreakpointsPredictor(search, outFilesList, logger, smFactory);
  return { predictor, cachedState };
};

// Additional sessions are started concurrently with the main one, to
// simulate compound launch configs.
const { predictor, cachedState } = createSession();
const otherSessions = Array.from({ length: Number(args.sessions ?? 1) - 1 }, createSession);
const post = <T>(session: inspector.Session, method: string, params?: object) =>
  new Promise<T>((resolve, reject) =>
    session.post(method, params, (err, result) => (err ? reject(err) : resolve(result as T)))
  );

const fmtMb = (n: number) => `${(n / 1024 / 1024).toFixed(1)}MB`;

/**
 * Bumps the mtime of `count` compiled files, including the one for the
 * predicted source, without changing their contents.
 */
const touchCompiledFiles = (count: number) => {
  if (!count) {
    return 0;
  }

  const dir = path.join(root, 'out/vs/base/common');
  const files = [
    path.join(dir, path.basename(args.source!).replace(/\.ts$/, '.js')),
    ...readdirSync(dir).filter(f => f.endsWith('.js')).map(f => path.join(dir, f)),
  ];
  const now = new Date();
  const touched = [...new Set(files)].slice(0, count);
  touched.forEach(f => utimesSync(f, now, now));
  return touched.length;
};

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
  const session = args.profile ? new inspector.Session() : undefined;
  if (session) {
    session.connect();
    await post(session, 'Profiler.enable');
    await post(session, 'Profiler.setSamplingInterval', { interval: 100 });
    await post(session, 'Profiler.start');
  }
  const t0 = performance.now();
  const [metadata] = await Promise.all([
    predictor.getPredictionForSource(source),
    ...otherSessions.map(s => s.predictor.getPredictionForSource(source)),
  ]);
  const t1 = performance.now();
  if (session) {
    const { profile } = await post<{ profile: object }>(session, 'Profiler.stop');
    writeFileSync(args.profile!, JSON.stringify(profile));
    session.disconnect();
  }
  await predictor.predictBreakpoints({
    source: { path: source },
    breakpoints: [{ line: 12 }, { line: 28 }],
  });
  const t2 = performance.now();
  await Promise.all([cachedState, ...otherSessions.map(s => s.cachedState)].map(s => s.flush()));
  const t3 = performance.now();

  let repeatMappingMs: number | undefined;
  if (args.repeat) {
    const touched = touchCompiledFiles(Number(args.touch ?? 0));
    // give the watcher a moment to report the changes
    await new Promise(r => setTimeout(r, 200));
    const second = createSession();
    const r0 = performance.now();
    const repeated = await second.predictor.getPredictionForSource(source);
    repeatMappingMs = Math.round(performance.now() - r0);
    if (repeated?.size !== metadata?.size) {
      throw new Error(`Repeated session found ${repeated?.size} files, expected ${metadata?.size}`);
    }
    if (
      touched && [...(repeated ?? [])].some(m => m.cacheKey !== statSync(m.compiledPath).mtimeMs)
    ) {
      throw new Error('Repeated session returned stale metadata');
    }
  }

  clearInterval(sampler);
  sample();

  let cacheSize = 0;
  const addSize = (p: string) => {
    const stat = statSync(p);
    if (stat.isDirectory()) {
      readdirSync(p).forEach(f => addSize(path.join(p, f)));
    } else {
      cacheSize += stat.size;
    }
  };
  try {
    addSize(cacheDir);
  } catch {
    // ignored
  }

  const result = {
    mode: args.mode,
    mappingMs: Math.round(t1 - t0),
    predictMs: Math.round(t2 - t1),
    storeMs: Math.round(t3 - t2),
    ...(repeatMappingMs !== undefined ? { repeatMappingMs } : {}),
    matched: metadata?.size ?? 0,
    predicted: predictor.predictedResolvedLocations({
      absolutePath: source,
      lineNumber: 12,
      columnNumber: 1,
    }).length,
    peakHeap: fmtMb(peakHeap),
    peakRss: fmtMb(peakRss),
    cache: fmtMb(cacheSize),
  };

  console.log(JSON.stringify(result));
  process.exit(0);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
