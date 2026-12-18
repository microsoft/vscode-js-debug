/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import * as l10n from '@vscode/l10n';
import { once } from 'events';
import { createWriteStream } from 'fs';
import { inject, injectable } from 'inversify';
import { pipeline } from 'stream/promises';
import { TextDecoder } from 'util';
import { createGzip } from 'zlib';
import Cdp from '../../cdp/api';
import { ICdpApi, ProtocolError as CdpProtocolError } from '../../cdp/connection';
import { DisposableList, IDisposable } from '../../common/disposable';
import { EventEmitter } from '../../common/events';
import { disposableTimeout } from '../../common/promiseUtil';
import { traceAlreadyRunning, traceCaptureError } from '../../dap/errors';
import { ProtocolError } from '../../dap/protocolError';
import { FS, FsPromises } from '../../ioc-extras';
import { IShutdownParticipants, ShutdownOrder } from '../../ui/shutdownParticipants';
import { IProfile, IProfiler, StartProfileParams } from '.';
import { TraceEventsExtractor } from './traceEventsExtractor';

/**
 * Categories the Edge/Chrome devtools Performance panel records with
 * (devtools-frontend `TimelineController#categoriesForRecording`, which is
 * `Trace.Types.Events.DefaultCategories` plus `OptionalCategories.JsSampling`),
 * plus `latencyInfo`, which older devtools versions also recorded.
 */
export const traceCategories: readonly string[] = [
  'blink.console',
  'blink.user_timing',
  'loading',
  'devtools.timeline',
  'disabled-by-default-devtools.target-rundown',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.stack',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.v8-source-rundown-sources',
  'disabled-by-default-devtools.v8-source-rundown',
  'disabled-by-default-layout_shift.debug',
  'disabled-by-default-v8.inspector',
  'disabled-by-default-v8.cpu_profiler.hires',
  'disabled-by-default-lighthouse',
  'v8.execute',
  'v8',
  'cppgc',
  'navigation',
  'rail',
  'disabled-by-default-v8.cpu_profiler',
  'latencyInfo',
];

/** Time to wait for the target to say whether it supports tracing. */
const supportCheckTimeout = 2000;
/** JSON-RPC error code for an unknown method. */
const methodNotFoundCode = -32601;
/** Bytes to read from the trace stream at once. */
const readChunkSize = 1 << 20;
/** Interval at which to check whether the CDP session closed while waiting. */
const closedCheckInterval = 500;
/** Time to wait for tracing to end when the session ends while recording. */
const abortTimeout = 2000;

/**
 * Formats a date like the devtools do in the name of saved traces, as
 * `YYYYMMDDTHHMMSS` in local time.
 */
const toISO8601Compact = (date: Date) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(n => String(n).padStart(2, '0'))
    .join('')
  + 'T'
  + [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map(n => String(n).padStart(2, '0'))
    .join('');

/**
 * Records a performance trace using the `Tracing` domain, as the Performance
 * panel in the browser devtools does, and saves it in the same gzipped
 * `{ metadata, traceEvents }` format that the devtools save traces in.
 */
@injectable()
export class TraceProfiler implements IProfiler<void> {
  public static readonly type = 'trace';
  public static readonly extension = '.json.gz';
  public static readonly label = l10n.t('Performance Trace');
  public static readonly description = l10n.t(
    'Records a trace like the Edge/Chrome devtools Performance panel, which you can open in VS Code or the devtools',
  );
  public static readonly editable = true;
  /** Selected by default where it's supported, as it has the most information. */
  public static readonly sortOrder = -1;
  public static readonly preferredEditors = [
    {
      extensionId: 'ms-vscode.vscode-js-profile-flame',
      viewType: 'jsProfileVisualizer.trace.flame',
    },
    {
      extensionId: 'ms-vscode.vscode-js-profile-table',
      viewType: 'jsProfileVisualizer.trace.table',
    },
  ];

  public static canApplyTo() {
    return true; // support is checked with the target in isSupported()
  }

  /**
   * Browser targets support the `Tracing` domain, but Node.js targets don't
   * (they have `NodeTracing` instead) and reply that the method wasn't found.
   * Returns undefined if the target didn't answer in time or another error
   * occurred, so that support is checked again later.
   */
  public static async isSupported(
    cdp: Cdp.Api,
    timeout = supportCheckTimeout,
  ): Promise<boolean | undefined> {
    let timer: IDisposable | undefined;
    try {
      return await Promise.race([
        cdp.session.sendOrDie('Tracing.getCategories', {}).then(() => true),
        new Promise<undefined>(resolve => (timer = disposableTimeout(() =>
          resolve(undefined), timeout))
        ),
      ]);
    } catch (e) {
      return e instanceof CdpProtocolError && e.cause?.code === methodNotFoundCode
        ? false
        : undefined;
    } finally {
      timer?.dispose();
    }
  }

  /**
   * Gets the default file name for the trace, matching the `Trace-*.json.gz`
   * names that the devtools save traces with.
   */
  public static getFilename(date = new Date()) {
    return `Trace-${toISO8601Compact(date)}${TraceProfiler.extension}`;
  }

  constructor(
    @inject(ICdpApi) private readonly cdp: Cdp.Api,
    @inject(FS) private readonly fs: FsPromises,
    @inject(IShutdownParticipants) private readonly shutdown: IShutdownParticipants,
  ) {}

  /**
   * @inheritdoc
   */
  public async start(_options: StartProfileParams<void>, file: string): Promise<IProfile> {
    const startTime = new Date();
    const params: Cdp.Tracing.StartParams = {
      transferMode: 'ReturnAsStream',
      streamFormat: 'json',
      streamCompression: 'none',
      bufferUsageReportingInterval: 1000,
      traceConfig: {
        recordMode: 'recordUntilFull',
        includedCategories: [...traceCategories],
        excludedCategories: ['*'],
      },
    };

    try {
      await this.cdp.session.sendOrDie('Tracing.start', params);
    } catch (e) {
      const message = e instanceof CdpProtocolError ? e.cause?.message : undefined;
      if (message && /already/i.test(message)) {
        throw new ProtocolError(traceAlreadyRunning());
      }

      throw new ProtocolError(traceCaptureError(message || String(e)));
    }

    return new TraceProfile(this.cdp, this.fs, this.shutdown, file, startTime);
  }
}

const enum State {
  Recording,
  Stopping,
  Stopped,
}

class TraceProfile implements IProfile {
  private readonly stopEmitter = new EventEmitter<void>();
  private readonly updateEmitter = new EventEmitter<string>();
  private readonly disposables = new DisposableList();
  private state = State.Recording;
  private stopPromise?: Promise<void>;
  private disposed = false;

  /**
   * @inheritdoc
   */
  public readonly onUpdate = this.updateEmitter.event;

  /**
   * @inheritdoc
   */
  public readonly onStop = this.stopEmitter.event;

  constructor(
    private readonly cdp: Cdp.Api,
    private readonly fs: FsPromises,
    shutdown: IShutdownParticipants,
    private readonly file: string,
    private readonly startTime: Date,
  ) {
    this.disposables.push(
      cdp.Tracing.on('bufferUsage', evt => {
        const fraction = evt.percentFull ?? evt.value;
        if (fraction !== undefined) {
          this.updateEmitter.fire(
            l10n.t('Trace buffer {0}% full', Math.round(fraction * 100)),
          );
        }
      }),
      // Make sure the browser isn't left tracing if the session ends (e.g. by
      // disconnecting from an attached browser) while recording.
      shutdown.register(ShutdownOrder.Final, () => this.abort()),
    );
  }

  /**
   * @inheritdoc
   */
  public dispose() {
    if (this.state === State.Recording) {
      this.abort();
    }

    if (!this.disposed) {
      this.disposed = true;
      this.disposables.dispose();
      this.stopEmitter.fire();
    }
  }

  /**
   * @inheritdoc
   */
  public stop() {
    this.stopPromise ??= this.stopAndSave();
    return this.stopPromise;
  }

  private async stopAndSave() {
    if (this.state !== State.Recording) {
      throw new ProtocolError(traceCaptureError(l10n.t('The trace was already stopped')));
    }

    this.state = State.Stopping;
    let stream: string | undefined;
    try {
      const complete = this.waitForComplete();
      try {
        await this.cdp.session.sendOrDie('Tracing.end', {});
      } catch (e) {
        complete.cancel();
        throw e;
      }

      const result = await complete.promise;
      stream = result.stream;
      if (!stream) {
        throw new Error(l10n.t('The browser did not return the trace'));
      }
      if (result.traceFormat && result.traceFormat !== 'json') {
        throw new Error(l10n.t('Unsupported trace format "{0}"', result.traceFormat));
      }

      await this.writeTrace(stream);
    } catch (e) {
      await this.fs.unlink(this.file).catch(() => undefined);
      throw new ProtocolError(
        traceCaptureError(
          e instanceof CdpProtocolError ? e.cause?.message || e.message : e.message,
        ),
      );
    } finally {
      if (stream) {
        await this.cdp.IO.close({ handle: stream });
      }

      this.state = State.Stopped;
      this.dispose();
    }
  }

  /**
   * Reads the trace from the stream and writes it gzipped to the file in the
   * format the devtools save traces in: metadata first, then the events.
   */
  private async writeTrace(handle: string) {
    const gzip = createGzip();
    const done = pipeline(gzip, createWriteStream(this.file));
    done.catch(() => undefined); // awaited below

    const write = async (chunk: string) => {
      if (chunk && !gzip.write(chunk)) {
        await Promise.race([once(gzip, 'drain'), done]);
      }
    };

    try {
      const metadata = {
        source: 'DevTools',
        startTime: this.startTime.toISOString(),
        dataOrigin: 'TraceEvents',
      };
      await write(`{"metadata": ${JSON.stringify(metadata, null, 2)},\n"traceEvents": [`);

      const extractor = new TraceEventsExtractor();
      const decoder = new TextDecoder();
      while (true) {
        const chunk = (await this.cdp.session.sendOrDie('IO.read', {
          handle,
          size: readChunkSize,
        })) as Cdp.IO.ReadResult;
        const text = chunk.base64Encoded
          ? decoder.decode(Buffer.from(chunk.data, 'base64'), { stream: !chunk.eof })
          : chunk.data;
        await write(extractor.push(text));
        if (chunk.eof) {
          break;
        }
      }

      if (!extractor.isComplete) {
        throw new Error(l10n.t('The trace was incomplete or in an unexpected format'));
      }

      await write(']}\n');
      gzip.end();
      await done;
    } catch (e) {
      gzip.destroy();
      await done.catch(() => undefined);
      throw e;
    }
  }

  /**
   * Waits for tracing to complete, rejecting if the session closes first or
   * after the timeout, if given.
   */
  private waitForComplete(timeout?: number) {
    let cancel!: () => void;
    const promise = new Promise<Cdp.Tracing.TracingCompleteEvent>((resolve, reject) => {
      const started = Date.now();
      const done = () => {
        clearInterval(interval);
        listener.dispose();
      };

      cancel = () => {
        done();
        reject(new Error('cancelled'));
      };

      const listener = this.cdp.Tracing.on('tracingComplete', evt => {
        done();
        resolve(evt);
      });

      const interval = setInterval(() => {
        if (this.cdp.session.isClosed()) {
          done();
          reject(new Error(l10n.t('The debug target closed before the trace was saved')));
        } else if (timeout !== undefined && Date.now() - started > timeout) {
          done();
          reject(new Error(l10n.t('Timed out waiting for the trace')));
        }
      }, closedCheckInterval);
    });

    promise.catch(() => undefined); // handled by callers
    return { promise, cancel };
  }

  /**
   * Stops tracing without saving the trace, called if the session ends while
   * recording. If the trace is being saved, waits for that to finish.
   */
  private async abort() {
    if (this.state !== State.Recording) {
      await this.stopPromise?.catch(() => undefined);
      return;
    }

    this.state = State.Stopped;
    if (!this.cdp.session.isClosed()) {
      const complete = this.waitForComplete(abortTimeout);
      if (await this.cdp.Tracing.end({})) {
        const result = await complete.promise.catch(() => undefined);
        if (result?.stream) {
          await this.cdp.IO.close({ handle: result.stream });
        }
      } else {
        complete.cancel();
      }
    }

    this.dispose();
  }
}
