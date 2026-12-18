/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import * as l10n from '@vscode/l10n';
import { inject, injectable, multiInject } from 'inversify';
import { homedir } from 'os';
import { basename, join } from 'path';
import * as vscode from 'vscode';
import { gunzipSync } from 'zlib';
import { getDefaultProfileName, ProfilerFactory } from '../../adapter/profiling';
import { iteratorFirst } from '../../common/arrayUtils';
import { Commands, ContextKey, setContextKey } from '../../common/contributionUtils';
import { DisposableList, IDisposable } from '../../common/disposable';
import { existsInjected, moveFile } from '../../common/fsUtils';
import { AnyLaunchConfiguration } from '../../configuration';
import Dap from '../../dap/api';
import { FS, FsPromises, SessionSubStates } from '../../ioc-extras';
import { DebugSessionTracker } from '../debugSessionTracker';
import { ManualTerminationCondition } from './manualTerminationCondition';
import { ITerminationCondition, ITerminationConditionFactory } from './terminationCondition';
import { UiProfileSession } from './uiProfileSession';

const isProfileCandidate = (session: vscode.DebugSession) =>
  '__pendingTargetId' in session.configuration;

const gzipExtension = '.gz';

/**
 * Gets whether the extension is installed and contributes the custom editor.
 */
const hasCustomEditor = (extensionId: string, viewType: string) => {
  const editors: { viewType?: string }[] | undefined = vscode.extensions.getExtension(extensionId)
    ?.packageJSON?.contributes?.customEditors;
  return !!editors?.some(e => e.viewType === viewType);
};

/**
 * Arguments provided in the `startProfile` command.
 */
export interface IStartProfileArguments {
  /**
   * Session ID to capture. If not provided, the user may be asked to pick
   * an available session.
   */
  sessionId?: string;
  /**
   * Type of profile to take. One of the "IProfiler.type" types: 'cpu',
   * 'heap', 'memory', or 'trace' (browser targets only). If not provided, the
   * user will be asked to pick.
   */
  type?: string;
  /**
   * Termination condition. If not provided, the user will be asked to pick.
   * Optionally pass arguments:
   *  - `manual` takes no arguments
   *  - `duration` takes a [number] of seconds
   *  - `breakpoint` takes a `[Array<number>]` of DAP breakpoint IDs. These can
   *    be found by calling the custom `getBreakpoints` method on a debug session.
   */
  termination?: string | { type: string; args?: ReadonlyArray<unknown> };

  /**
   * Command to run when the profile has completed. If not provided, the
   * profile will be opened in a new untitled editor. The command will receive
   * an `IProfileCallbackArguments` object.
   */
  onCompleteCommand?: string;
}

/**
 * Arguments given to the `onCompleteCommand`.
 */
export interface IProfileCallbackArguments {
  /**
   * String contents of the profile. Gzipped profiles, such as performance
   * traces, are decompressed.
   */
  contents: string;

  /**
   * Suggested file name of the profile. For gzipped profiles, this omits
   * the `.gz` extension, matching the decompressed contents.
   */
  basename: string;
}

@injectable()
export class UiProfileManager implements IDisposable {
  private statusBarItem?: vscode.StatusBarItem;
  /** Last chosen profile type, keyed by the set of types that were offered. */
  private readonly lastChosenType = new Map<string, string>();
  private lastChosenTermination: string | undefined;
  private readonly activeSessions = new Map<string, /* debug session id */ UiProfileSession>();
  private readonly disposables = new DisposableList();

  constructor(
    @inject(DebugSessionTracker) private readonly tracker: DebugSessionTracker,
    @inject(FS) private readonly fs: FsPromises,
    @inject(SessionSubStates) private readonly sessionStates: SessionSubStates,
    @multiInject(ITerminationConditionFactory) private readonly terminationConditions:
      ReadonlyArray<ITerminationConditionFactory>,
  ) {
    this.disposables.push(
      vscode.debug.onDidReceiveDebugSessionCustomEvent(event => {
        if (event.event !== 'profileStarted') {
          return;
        }

        const args = event.body as Dap.ProfileStartedEventParams;
        let session = this.activeSessions.get(event.session.id);
        if (!session) {
          session = new UiProfileSession(
            event.session,
            ProfilerFactory.ctors.find(t => t.type === args.type) || ProfilerFactory.ctors[0],
            new ManualTerminationCondition(),
          );
          this.registerSession(session);
        }

        session.setFile(args.file);
      }),
    );
  }

  /**
   * Starts a profiling session.
   */
  public async start(args: IStartProfileArguments) {
    let maybeSession: vscode.DebugSession | undefined;
    const candidates = [...this.tracker.getConcreteSessions()].filter(isProfileCandidate);
    if (args.sessionId) {
      maybeSession = candidates.find(s => s.id === args.sessionId);
    } else {
      maybeSession = await this.pickSession(candidates);
    }

    if (!maybeSession) {
      return; // cancelled or invalid
    }

    const session = maybeSession;
    const existing = this.activeSessions.get(session.id);
    if (existing) {
      if (!(await this.alreadyRunningSession(existing))) {
        return;
      }
    }

    const impl = await this.pickType(session, args.type);
    if (!impl) {
      return;
    }

    let termination: ITerminationCondition | undefined;
    if (!impl.instant) {
      termination = await this.pickTermination(session, args.termination);
      if (!termination) {
        return;
      }
    }

    const uiSession = new UiProfileSession(session, impl, termination);
    if (!uiSession) {
      return;
    }

    this.registerSession(uiSession, args.onCompleteCommand);
    await uiSession.start();

    if (impl.instant) {
      await uiSession.stop();
    }
  }

  /**
   * Stops the profiling session if it exists.
   */
  public async stop(sessionId?: string) {
    let uiSession: UiProfileSession | undefined;
    if (sessionId) {
      uiSession = this.activeSessions.get(sessionId);
    } else {
      const session = await this.pickSession(
        [...this.activeSessions.values()].map(s => s.session),
      );
      uiSession = session && this.activeSessions.get(session.id);
    }

    if (!uiSession) {
      return;
    }

    this.sessionStates.remove(uiSession.session.id);
    await uiSession.stop();
  }

  /**
   * @inheritdoc
   */
  public dispose() {
    for (const session of this.activeSessions.values()) {
      session.dispose();
    }

    this.activeSessions.clear();
    this.disposables.dispose();
  }

  /**
   * Starts tracking a UI profile session in the manager.
   */
  private registerSession(uiSession: UiProfileSession, onCompleteCommand?: string) {
    this.activeSessions.set(uiSession.session.id, uiSession);
    this.sessionStates.add(uiSession.session.id, l10n.t('Profiling'));
    uiSession.onStatusChange(() => this.updateStatusBar());
    uiSession.onStop(file => {
      if (file) {
        this.openProfileFile(uiSession, onCompleteCommand, uiSession.session, file);
      }

      this.activeSessions.delete(uiSession.session.id);
      this.sessionStates.remove(uiSession.session.id);
      uiSession.dispose();
      this.updateStatusBar();
    });
    this.updateStatusBar();
  }

  /**
   * Opens the profile file within the UI, called
   * when a session ends gracefully.
   */
  private async openProfileFile(
    uiSession: UiProfileSession,
    onCompleteCommand: string | undefined,
    session: vscode.DebugSession,
    sourceFile: string,
  ) {
    const { impl } = uiSession;
    if (!(await existsInjected(this.fs, sourceFile))) {
      return; // saving the profile failed, which the adapter reports
    }

    if (onCompleteCommand) {
      const gzipped = impl.extension.endsWith(gzipExtension);
      const contents = await this.fs.readFile(sourceFile);
      return Promise.all([
        vscode.commands.executeCommand(onCompleteCommand, {
          contents: (gzipped ? gunzipSync(contents) : contents).toString('utf-8'),
          basename: basename(sourceFile)
            + (gzipped ? impl.extension.slice(0, -gzipExtension.length) : impl.extension),
        } as IProfileCallbackArguments),
        this.fs.unlink(sourceFile),
      ]);
    }

    const directory = session.workspaceFolder?.uri.fsPath
      ?? vscode.workspace.workspaceFolders?.[0].uri.fsPath
      ?? homedir();

    const filename = impl.getFilename?.() ?? getDefaultProfileName() + impl.extension;
    // todo: open as untitled, see: https://github.com/microsoft/vscode/issues/93441
    const fileUri = vscode.Uri.file(join(directory, filename));
    await moveFile(this.fs, sourceFile, fileUri.fsPath);

    if (impl.editable) {
      const viewType = impl.preferredEditors?.find(e => hasCustomEditor(e.extensionId, e.viewType))
        ?.viewType;
      if (viewType) {
        try {
          await vscode.commands.executeCommand('vscode.openWith', fileUri, viewType);
          return;
        } catch {
          // fall back to the default editor
        }
      }
    }

    await vscode.commands.executeCommand(
      impl.editable ? 'vscode.open' : 'revealInExplorer',
      fileUri,
    );
  }

  /**
   * Updates the status bar based on the state of current debug sessions.
   */
  private updateStatusBar() {
    if (this.activeSessions.size === 0) {
      this.statusBarItem?.hide();
      setContextKey(vscode.commands, ContextKey.IsProfiling, false);
      return;
    }

    if (!this.statusBarItem) {
      this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 500);
      this.statusBarItem.command = Commands.StopProfile;
    }

    setContextKey(vscode.commands, ContextKey.IsProfiling, true);

    const session = iteratorFirst(this.activeSessions.values());
    if (session && this.activeSessions.size === 1) {
      this.statusBarItem.text = session.status
        ? l10n.t('{0} Click to Stop Profiling ({1})', '$(loading~spin)', session.status)
        : l10n.t('{0} Click to Stop Profiling', '$(loading~spin)');
    } else {
      this.statusBarItem.text = l10n.t(
        '{0} Click to Stop Profiling ({1} sessions)',
        '$(loading~spin)',
        this.activeSessions.size,
      );
    }

    this.statusBarItem.show();
  }

  /**
   * Triggered when we try to profile a session we're already profiling. Asks
   * if they want to stop and start profiling it again.
   */
  private async alreadyRunningSession(existing: UiProfileSession) {
    const yes = l10n.t('Yes');
    const no = l10n.t('No');
    const stopExisting = await vscode.window.showErrorMessage(
      l10n.t(
        'A profiling session is already running, would you like to stop it and start a new session?',
      ),
      yes,
      no,
    );

    if (stopExisting !== yes) {
      return false;
    }

    await this.stop(existing.session.id);
    return true;
  }

  /**
   * Quickpick to select any of the given candidate sessions.
   */
  private async pickSession(candidates: ReadonlyArray<vscode.DebugSession>) {
    if (candidates.length === 0) {
      return;
    }

    if (candidates.length === 1) {
      return candidates[0];
    }

    const chosen = await vscode.window.showQuickPick(
      candidates.map(c => ({ label: c.name, id: c.id })),
    );
    return chosen && candidates.find(c => c.id === chosen.id);
  }

  /**
   * Picks the profiler type to run in the session.
   */
  private async pickType(session: vscode.DebugSession, suggestedType?: string) {
    if (suggestedType) {
      // The adapter checks whether the target supports the type when starting
      // and reports an error if it doesn't.
      const ctor = ProfilerFactory.ctors.find(t => t.type === suggestedType);
      if (!ctor) {
        vscode.window.showErrorMessage(l10n.t('Unknown profile type "{0}"', suggestedType));
      }

      return ctor;
    }

    const supported = await this.getSupportedTypes(session);
    // Remember the last choice separately for each set of offered profilers,
    // so that e.g. choosing a CPU profile for a Node.js program (where traces
    // aren't available) doesn't change the default for browsers.
    const key = supported.map(t => t.type).join(',');
    const chosen = await this.pickWithLastDefault(
      l10n.t('Type of profile'),
      supported,
      this.lastChosenType.get(key),
    );
    if (chosen) {
      this.lastChosenType.set(key, chosen.label);
    }

    return chosen;
  }

  /**
   * Gets the profilers that the session's target supports.
   */
  private async getSupportedTypes(session: vscode.DebugSession) {
    try {
      const { types }: Dap.GetSupportedProfilersResult = await session.customRequest(
        'getSupportedProfilers',
        {},
      );
      return ProfilerFactory.ctors.filter(ctor => types.includes(ctor.type));
    } catch {
      // the target isn't ready yet; offer the profilers that don't need checks
      const params = session.configuration as AnyLaunchConfiguration;
      return ProfilerFactory.ctors.filter(ctor => !ctor.isSupported && ctor.canApplyTo(params));
    }
  }

  /**
   * Picks the termination condition to use for the session.
   */
  private async pickTermination(
    session: vscode.DebugSession,
    suggested: IStartProfileArguments['termination'],
  ) {
    if (suggested) {
      const s = typeof suggested === 'string' ? { type: suggested } : suggested;
      return this.terminationConditions
        .find(t => t.id === s.type)
        ?.onPick(session, ...(s.args ?? []));
    }

    const chosen = await this.pickWithLastDefault(
      l10n.t('How long to run the profile'),
      this.terminationConditions,
      this.lastChosenTermination,
    );
    if (chosen) {
      this.lastChosenTermination = chosen.label;
    }

    return chosen?.onPick(session);
  }

  private async pickWithLastDefault<
    T extends { label: string; description?: string; sortOrder?: number },
  >(title: string, items: ReadonlyArray<T>, lastLabel?: string): Promise<T | undefined> {
    if (items.length <= 1) {
      return items[0]; // first T or undefined
    }

    const quickpick = vscode.window.createQuickPick();
    quickpick.title = title;
    quickpick.items = items
      .slice()
      .sort((a, b) => {
        if (a.label === lastLabel || b.label === lastLabel) {
          return a.label === lastLabel ? -1 : 1;
        }

        return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
      })
      .map(ctor => ({ label: ctor.label, description: ctor.description, alwaysShow: true }));

    const chosen = await new Promise<string | undefined>(resolve => {
      quickpick.onDidAccept(() => resolve(quickpick.selectedItems[0]?.label));
      quickpick.onDidHide(() => resolve(undefined));
      quickpick.show();
    });

    quickpick.dispose();

    if (!chosen) {
      return;
    }

    return items.find(c => c.label === chosen);
  }
}
