/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import { IDisposable } from '../../common/events';
import { ILogger, LogTag } from '../../common/logging';
import { isSubpathOrEqualTo } from '../../common/pathUtils';

/**
 * How long the extension folder must go without changes before reloading.
 * Watch builds often write their output in several bursts (one per bundle)
 * with gaps of up to a second or so between them, and each burst must not
 * become a reload of its own.
 */
const QUIET_PERIOD_MS = 1500;

/**
 * How long after a reload before another may start. A reload replaces the
 * extension's service worker, and reloading again while the new worker is
 * still running its startup code tears the extension away from under it,
 * which surfaces as spurious errors from that worker (such as
 * webextension-polyfill's "should only be loaded in a browser extension").
 */
const COOLDOWN_MS = 2000;

/**
 * Whether a change at `relativePath` under the extension folder can affect
 * the extension: changes in dependency or hidden folders, or in the browser
 * profile if it lives inside the extension folder, are ignored, since the
 * browser writes to its profile as it runs and reloading on that would loop.
 */
export const isRelevantExtensionChange = (
  extensionPath: string,
  relativePath: string,
  ignoreDirs: ReadonlyArray<string>,
) => {
  const segments = relativePath.split(/[\\/]/);
  if (segments.some(s => s === 'node_modules' || (s.startsWith('.') && s.length > 1))) {
    return false;
  }

  const absolute = path.join(extensionPath, relativePath);
  return !ignoreDirs.some(dir => isSubpathOrEqualTo(dir, absolute));
};

/**
 * Turns a stream of change notifications into reloads: one reload once
 * changes have been quiet for `quietPeriodMs`, never starting within
 * `cooldownMs` of the previous reload finishing, and never two at once.
 * Changes that arrive while a reload is running or cooling down are folded
 * into a single reload afterwards.
 */
export class ReloadScheduler implements IDisposable {
  private timer?: NodeJS.Timeout;
  private reloading = false;
  private pending = false;
  private disposed = false;
  private cooldownUntil = 0;

  constructor(
    private readonly reload: () => Promise<void>,
    private readonly onError: (e: unknown) => void,
    private readonly quietPeriodMs = QUIET_PERIOD_MS,
    private readonly cooldownMs = COOLDOWN_MS,
  ) {}

  /** Notes a change, (re)starting the wait before the next reload. */
  public schedule() {
    if (this.disposed) {
      return;
    }

    if (this.reloading) {
      this.pending = true;
      return;
    }

    if (this.timer) {
      clearTimeout(this.timer);
    }
    const wait = Math.max(this.quietPeriodMs, this.cooldownUntil - Date.now());
    this.timer = setTimeout(() => this.run(), wait);
  }

  private async run() {
    this.timer = undefined;
    if (this.disposed) {
      return;
    }

    this.reloading = true;
    try {
      await this.reload();
    } catch (e) {
      this.onError(e);
    } finally {
      this.reloading = false;
      this.cooldownUntil = Date.now() + this.cooldownMs;
      if (this.pending) {
        this.pending = false;
        this.schedule();
      }
    }
  }

  public dispose() {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
    }
  }
}

/**
 * Watches an unpacked extension's directory and invokes `reload` when its
 * contents change. Used for launched browsers where the extension can be
 * re-installed over CDP (`Extensions.loadUnpacked`), which restarts its
 * service worker and re-attaches the debugger via the normal target flow.
 */
export class ExtensionAutoReloader implements IDisposable {
  private watcher?: fs.FSWatcher;
  private readonly scheduler: ReloadScheduler;

  constructor(
    extensionPath: string,
    ignoreDirs: ReadonlyArray<string>,
    reload: () => Promise<void>,
    logger: ILogger,
  ) {
    this.scheduler = new ReloadScheduler(
      reload,
      e => logger.warn(LogTag.RuntimeTarget, 'Error reloading extension', e),
    );

    const onChange = (_event: string, filename: string | Buffer | null) => {
      if (!filename || isRelevantExtensionChange(extensionPath, filename.toString(), ignoreDirs)) {
        this.scheduler.schedule();
      }
    };

    try {
      this.watcher = fs.watch(extensionPath, { recursive: true }, onChange);
    } catch {
      try {
        // recursive watches are unavailable on some platforms; a top-level
        // watch still catches typical bundler output rewrites
        this.watcher = fs.watch(extensionPath, onChange);
      } catch (e) {
        logger.warn(
          LogTag.RuntimeTarget,
          'Could not watch the extension directory for changes; auto-reload disabled',
          { extensionPath, error: e },
        );
      }
    }
  }

  public dispose() {
    this.scheduler.dispose();
    this.watcher?.close();
  }
}
