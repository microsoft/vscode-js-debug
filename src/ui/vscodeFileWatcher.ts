/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { inject, injectable } from 'inversify';
import micromatch from 'micromatch';
import type * as vscodeType from 'vscode';
import { EventEmitter } from '../common/events';
import {
  FileChangeKind,
  IFileChange,
  IFileWatcher,
  IFileWatcherFactory,
} from '../common/fileWatcher';
import { forceForwardSlashes } from '../common/pathUtils';
import { VSCodeApi } from '../ioc-extras';

/**
 * Watcher using VS Code's file watcher, which is native on all platforms and
 * shares watches of workspace folders with the editor.
 */
@injectable()
export class VSCodeFileWatcherFactory implements IFileWatcherFactory {
  constructor(@inject(VSCodeApi) private readonly vscode: typeof vscodeType) {}

  /** @inheritdoc */
  public watch(directory: string): IFileWatcher | undefined {
    const { workspace, RelativePattern, Uri } = this.vscode;
    const uri = Uri.file(directory);

    // Events from recursive watchers are filtered by `files.watcherExclude`.
    // Custom excludes might cover directories that will contain compiled
    // files later, which we can't detect, so don't watch at all if there
    // are any. The defaults are checked against each file in `isWatched`.
    const excludeSetting = workspace.getConfiguration('files', uri).inspect<
      Record<string, boolean>
    >('watcherExclude');
    if (
      excludeSetting?.globalValue
      || excludeSetting?.workspaceValue
      || excludeSetting?.workspaceFolderValue
    ) {
      return undefined;
    }

    const watcher = workspace.createFileSystemWatcher(new RelativePattern(uri, '**'));
    const changeEmitter = new EventEmitter<IFileChange>();
    const fire = (kind: FileChangeKind) => (u: vscodeType.Uri) =>
      changeEmitter.fire({ path: u.fsPath, kind });
    const listeners = [
      watcher.onDidCreate(fire(FileChangeKind.Created)),
      watcher.onDidChange(fire(FileChangeKind.Changed)),
      watcher.onDidDelete(fire(FileChangeKind.Deleted)),
    ];

    const excludes = Object.entries(excludeSetting?.defaultValue ?? {})
      .filter(([, enabled]) => enabled)
      .map(([pattern]) => micromatch.matcher(pattern, { dot: true, nocase: true }));
    const folder = workspace.getWorkspaceFolder(uri)?.uri.fsPath;
    const isExcluded = (path: string) => {
      const absolute = forceForwardSlashes(path);
      const relative = folder && path.length > folder.length
        && forceForwardSlashes(path.slice(folder.length)).replace(/^\//, '');
      return excludes.some(m => m(absolute) || (!!relative && m(relative)));
    };

    return {
      onDidChange: changeEmitter.event,
      // VS Code doesn't tell extensions about dropped events
      onDidFail: new EventEmitter<void>().event,
      isWatched: path => !isExcluded(path),
      dispose: () => {
        listeners.forEach(l => l.dispose());
        watcher.dispose();
        changeEmitter.dispose();
      },
    };
  }
}
