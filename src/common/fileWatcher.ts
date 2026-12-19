/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import * as fs from 'fs';
import { injectable } from 'inversify';
import { join } from 'path';
import { EventEmitter, IDisposable, IEvent } from './events';

export const enum FileChangeKind {
  Created,
  Changed,
  Deleted,
}

export interface IFileChange {
  /** Absolute path of the file or directory that changed. */
  path: string;
  kind: FileChangeKind;
}

export interface IFileWatcher extends IDisposable {
  /** Fires when a file or directory in the watched directory changes. */
  readonly onDidChange: IEvent<IFileChange>;

  /**
   * Fires if the watcher may have missed changes, after which it should no
   * longer be relied on.
   */
  readonly onDidFail: IEvent<void>;

  /**
   * Gets whether changes to the given path are reported by the watcher. A
   * watcher might be configured to ignore some paths.
   */
  isWatched(path: string): boolean;
}

export const IFileWatcherFactory = Symbol('IFileWatcherFactory');

export interface IFileWatcherFactory {
  /**
   * Recursively watches the given directory. Returns undefined if the
   * directory can't be watched reliably.
   */
  watch(directory: string): IFileWatcher | undefined;
}

/**
 * Watcher using Node's recursive `fs.watch`. This is only enabled on Windows
 * and macOS, where it's backed by native recursive watching. On Linux it's
 * implemented by watching every directory individually, which is expensive
 * for large trees and can exhaust the inotify watch limit.
 */
@injectable()
export class NodeFileWatcherFactory implements IFileWatcherFactory {
  protected readonly platform: string = process.platform;

  /** @inheritdoc */
  public watch(directory: string): IFileWatcher | undefined {
    if (this.platform !== 'win32' && this.platform !== 'darwin') {
      return undefined;
    }

    const changeEmitter = new EventEmitter<IFileChange>();
    const failEmitter = new EventEmitter<void>();
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(directory, { recursive: true, persistent: false });
    } catch {
      return undefined;
    }

    let failed = false;
    const fail = () => {
      if (!failed) {
        failed = true;
        failEmitter.fire();
      }
    };

    watcher.on('error', fail);
    watcher.on('change', (eventType, filename) => {
      if (!filename) {
        fail(); // we don't know what changed
        return;
      }

      const path = join(directory, filename.toString());
      if (eventType === 'change') {
        changeEmitter.fire({ path, kind: FileChangeKind.Changed });
      } else {
        // 'rename' is fired for both creations and deletions
        changeEmitter.fire({
          path,
          kind: fs.existsSync(path) ? FileChangeKind.Created : FileChangeKind.Deleted,
        });
      }
    });

    return {
      onDidChange: changeEmitter.event,
      onDidFail: failEmitter.event,
      isWatched: () => true,
      dispose: () => {
        watcher.close();
        changeEmitter.dispose();
        failEmitter.dispose();
      },
    };
  }
}
