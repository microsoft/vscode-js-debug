/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { ScriptSkipper } from '../../adapter/scriptSkipper/implementation';
import Cdp from '../../cdp/api';
import CdpConnection from '../../cdp/connection';
import { EventEmitter, IDisposable } from '../../common/events';
import { ILogger, LogTag } from '../../common/logging';
import { delay } from '../../common/promiseUtil';
import { ISourcePathResolver } from '../../common/sourcePathResolver';
import { AnyChromiumConfiguration } from '../../configuration';
import { IBrowserVersionMetrics } from '../../telemetry/classification';
import { ITelemetryReporter } from '../../telemetry/telemetryReporter';
import { ITargetOrigin } from '../targetOrigin';
import { BrowserTarget, BrowserTargetType, domDebuggerTypes, jsTypes } from './browserTargets';
import { isExtensionServiceWorker } from './extensionId';
import { FrameModel } from './frames';
import { ServiceWorkerModel } from './serviceWorkers';
import { IBrowserProcess } from './spawn/browserProcess';

export class BrowserTargetManager implements IDisposable {
  private _connection: CdpConnection;
  private _targets: Map<Cdp.Target.SessionID, BrowserTarget> = new Map();
  protected readonly _browser: Cdp.Api;
  private readonly _detachedTargets = new Set();
  readonly frameModel = new FrameModel();
  readonly serviceWorkerModel = new ServiceWorkerModel(this.frameModel, this.logger);
  private _lifecycleQueue = Promise.resolve();
  _sourcePathResolver: ISourcePathResolver;
  _targetOrigin: ITargetOrigin;
  _scriptSkipper?: ScriptSkipper;

  private _onTargetAddedEmitter = new EventEmitter<BrowserTarget>();
  private _onTargetRemovedEmitter = new EventEmitter<BrowserTarget>();
  readonly onTargetAdded = this._onTargetAddedEmitter.event;
  readonly onTargetRemoved = this._onTargetRemovedEmitter.event;

  static async connect(
    connection: CdpConnection,
    process: undefined | IBrowserProcess,
    sourcePathResolver: ISourcePathResolver,
    launchParams: AnyChromiumConfiguration,
    logger: ILogger,
    telemetry: ITelemetryReporter,
    targetOrigin: ITargetOrigin,
  ): Promise<BrowserTargetManager | undefined> {
    const rootSession = connection.rootSession();
    const result = await rootSession.Target.attachToBrowserTarget({});
    if (!result) return;
    const browserSession = connection.createSession(result.sessionId);
    return new this(
      connection,
      process,
      browserSession,
      sourcePathResolver,
      logger,
      telemetry,
      launchParams,
      targetOrigin,
    );
  }

  constructor(
    connection: CdpConnection,
    private process: IBrowserProcess | undefined,
    browserSession: Cdp.Api,
    sourcePathResolver: ISourcePathResolver,
    private readonly logger: ILogger,
    private readonly telemetry: ITelemetryReporter,
    protected readonly launchParams: AnyChromiumConfiguration,
    targetOrigin: ITargetOrigin,
  ) {
    this._connection = connection;
    this._sourcePathResolver = sourcePathResolver;
    this._browser = browserSession;
    this._targetOrigin = targetOrigin;
    this.serviceWorkerModel.onDidChange(() => {
      for (const target of this._targets.values()) {
        if (target.type() === BrowserTargetType.ServiceWorker) {
          target._onNameChangedEmitter.fire();
        }
      }
    });
  }

  dispose() {
    this.serviceWorkerModel.dispose();
  }

  targetList() {
    return Array.from(this._targets.values()).filter(target => jsTypes.has(target.type()));
  }

  /**
   * Gets information of available page targets matching the filter.
   */

  public async getCandiateInfo(filter?: (target: Cdp.Target.TargetInfo) => boolean) {
    const targets = await this._browser.Target.getTargets({});
    if (!targets) {
      return [];
    }

    return filter ? targets.targetInfos.filter(filter) : targets.targetInfos;
  }

  async closeBrowser(): Promise<void> {
    if (this.launchParams.request === 'launch') {
      if (this.launchParams.cleanUp === 'wholeBrowser') {
        await this._browser.Browser.close({});
        this.process?.kill();
      } else {
        for (const target of this._targets.values()) {
          await this._browser.Target.closeTarget({ targetId: target.targetId });
          this._connection.close();
        }
      }

      this.process = undefined;
    }
  }

  /**
   * Wakes the service worker of the given extension so that it exposes a CDP
   * target we can attach to.
   *
   * MV3 extension service workers are torn down when idle, and a stopped
   * worker has no target at all — so there is nothing for
   * {@link waitForMainTarget} to match until something causes it to start.
   * `ServiceWorker.startWorker` starts it on demand. The domain is not
   * available on the browser session, so this borrows a page target's session.
   *
   * Best-effort: failures are logged and ignored, since the worker may also
   * start on its own.
   */
  public async wakeExtensionServiceWorker(extensionId: string): Promise<void> {
    const scopeURL = `chrome-extension://${extensionId}/`;
    const targets = await this._browser.Target.getTargets({});
    const page = targets?.targetInfos.find(t => t.type === BrowserTargetType.Page);
    if (!page) {
      this.logger.info(
        LogTag.RuntimeTarget,
        'No page target available to start the extension service worker from',
        { scopeURL },
      );
      return;
    }

    const attached = await this._browser.Target.attachToTarget({
      targetId: page.targetId,
      flatten: true,
    });
    if (!attached) {
      return;
    }

    const session = this._connection.createSession(attached.sessionId);
    try {
      await session.ServiceWorker.enable({});
      await session.ServiceWorker.startWorker({ scopeURL });
      this.logger.verbose(LogTag.RuntimeTarget, 'Requested extension service worker start', {
        scopeURL,
      });
    } catch (e) {
      this.logger.info(LogTag.RuntimeTarget, 'Could not start extension service worker', {
        scopeURL,
        error: e,
      });
    } finally {
      this._connection.disposeSession(attached.sessionId);
      await this._browser.Target.detachFromTarget({ sessionId: attached.sessionId });
    }
  }

  /**
   * Lists the script URLs of the extension service workers registered in the
   * browser, including stopped ones, which have no target. Like
   * {@link wakeExtensionServiceWorker} this borrows a page target's session.
   */
  public async getExtensionWorkerScripts(): Promise<string[]> {
    const targets = await this._browser.Target.getTargets({});
    const page = targets?.targetInfos.find(t => t.type === BrowserTargetType.Page);
    if (!page) {
      return [];
    }

    const attached = await this._browser.Target.attachToTarget({
      targetId: page.targetId,
      flatten: true,
    });
    if (!attached) {
      return [];
    }

    const scripts = new Set<string>();
    const session = this._connection.createSession(attached.sessionId);
    const listener = session.ServiceWorker.on('workerVersionUpdated', ({ versions }) => {
      for (const { scriptURL } of versions) {
        if (scriptURL.startsWith('chrome-extension://')) {
          scripts.add(scriptURL);
        }
      }
    });
    try {
      // enabling reports every registration's versions as events
      await session.ServiceWorker.enable({});
      await delay(200);
    } finally {
      listener.dispose();
      this._connection.disposeSession(attached.sessionId);
      await this._browser.Target.detachFromTarget({ sessionId: attached.sessionId });
    }

    return [...scripts];
  }

  /**
   * Reads the manifest of the extension that a running service worker or page
   * target belongs to, as the browser loaded it. Briefly attaches to the target
   * to evaluate `chrome.runtime.getManifest()`; undefined if that fails.
   */
  public async getExtensionManifest(
    targetId: Cdp.Target.TargetID,
  ): Promise<{ name?: unknown; version?: unknown } | undefined> {
    const attached = await this._browser.Target.attachToTarget({ targetId, flatten: true });
    if (!attached) {
      return undefined;
    }

    const session = this._connection.createSession(attached.sessionId);
    try {
      const result = await session.Runtime.evaluate({
        expression: 'chrome.runtime.getManifest()',
        returnByValue: true,
      });
      return result?.exceptionDetails ? undefined : result?.result.value;
    } finally {
      this._connection.disposeSession(attached.sessionId);
      await this._browser.Target.detachFromTarget({ sessionId: attached.sessionId });
    }
  }

  /**
   * Turns on the chrome://extensions developer-mode UI so the unpacked
   * extension's "service worker" and error links are usable. The API behind
   * the UI toggle is only exposed on the extensions WebUI page, so this
   * navigates the launcher's initial blank tab there (or opens a tab when
   * there is none) and leaves the page open — visible confirmation for the
   * developer that their extension loaded. Best-effort: failures are logged
   * and ignored.
   */
  public async enableExtensionDeveloperMode(): Promise<void> {
    try {
      const targets = await this._browser.Target.getTargets({});
      const blank = targets?.targetInfos.find(
        t => t.type === BrowserTargetType.Page && (t.url === 'about:blank' || t.url === ''),
      );

      const targetId = blank?.targetId;
      let navigated = false;
      if (targetId) {
        const attached = await this._browser.Target.attachToTarget({ targetId, flatten: true });
        if (attached) {
          const session = this._connection.createSession(attached.sessionId);
          try {
            navigated = !!(await session.Page.navigate({ url: 'chrome://extensions/' }));
            if (navigated) {
              await this.toggleDeveloperModeOn(session);
            }
          } finally {
            this._connection.disposeSession(attached.sessionId);
            await this._browser.Target.detachFromTarget({ sessionId: attached.sessionId });
          }
        }
      }

      // no blank tab to reuse (or it refused the WebUI navigation): open the
      // page in its own tab instead, and keep it open
      if (!navigated) {
        const created = await this._browser.Target.createTarget({ url: 'chrome://extensions/' });
        if (!created) {
          return;
        }

        const attached = await this._browser.Target.attachToTarget({
          targetId: created.targetId,
          flatten: true,
        });
        if (!attached) {
          return;
        }

        const session = this._connection.createSession(attached.sessionId);
        try {
          await this.toggleDeveloperModeOn(session);
        } finally {
          this._connection.disposeSession(attached.sessionId);
          await this._browser.Target.detachFromTarget({ sessionId: attached.sessionId });
        }
      }
    } catch (e) {
      this.logger.info(LogTag.RuntimeTarget, 'Could not enable extension developer mode', {
        error: e,
      });
    }
  }

  private async toggleDeveloperModeOn(session: Cdp.Api): Promise<void> {
    // the WebUI may not have loaded far enough to expose the API yet
    for (let attempt = 0; attempt < 5; attempt++) {
      const result = await session.Runtime.evaluate({
        expression:
          'new Promise(r => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, () => r(true)))',
        awaitPromise: true,
        returnByValue: true,
      });
      if (result?.result.value === true) {
        this.logger.verbose(LogTag.RuntimeTarget, 'Enabled extension developer mode');
        return;
      }
      await new Promise(r => setTimeout(r, 300));
    }
  }

  /**
   * Returns a promise that pends until the first target matching the given
   * filter attaches.
   */
  public waitForMainTarget(
    filter?: (target: Cdp.Target.TargetInfo) => boolean,
  ): Promise<BrowserTarget | undefined> {
    let callback: (result: BrowserTarget | undefined) => void;
    const promise = new Promise<BrowserTarget | undefined>(f => (callback = f));
    const attachInner = async (targetInfo: Cdp.Target.TargetInfo) => {
      if (
        [...this._targets.values()].some(t => t.targetId === targetInfo.targetId)
        || this._detachedTargets.has(targetInfo.targetId)
      ) {
        return; // targetInfoChanged on something we're already connected to
      }

      if (filter && !filter(targetInfo)) {
        return;
      }

      // Watch for info updates in case things come through while we're
      // still attaching. See: https://github.com/microsoft/vscode/issues/90149
      const updateListener = this._browser.Target.on('targetInfoChanged', evt => {
        if (evt.targetInfo.targetId === targetInfo.targetId) {
          targetInfo = evt.targetInfo;
        }
      });

      let response: Cdp.Target.AttachToBrowserTargetResult | undefined;
      try {
        response = await this._browser.Target.attachToTarget({
          targetId: targetInfo.targetId,
          flatten: true,
        });
      } finally {
        updateListener.dispose();
      }

      if (!response) {
        callback(undefined);
        return;
      }

      callback(this.attachedToTarget(targetInfo, response.sessionId, true));
    };

    this._browser.Target.setDiscoverTargets({ discover: true });

    this._browser.Target.on(
      'targetCreated',
      this.enqueueLifecycleFn(evt => attachInner(evt.targetInfo)),
    );

    this._browser.Target.on(
      'targetInfoChanged',
      evt => this._targetInfoChanged(evt.targetInfo, this.enqueueLifecycleFn(attachInner)),
    );

    this._browser.Target.on(
      'detachedFromTarget',
      this.enqueueLifecycleFn(async event => {
        if (event.targetId) {
          await this._detachedFromTarget(event.sessionId, false);
        }
      }),
    );

    return promise;
  }

  /**
   * Enqueues the function call to be run in the lifecycle of attach and
   * detach events.
   */
  protected enqueueLifecycleFn<T>(fn: (arg: T) => Promise<void>) {
    return (arg: T) => (this._lifecycleQueue = this._lifecycleQueue.then(() => fn(arg)));
  }

  protected attachedToTarget(
    targetInfo: Cdp.Target.TargetInfo,
    sessionId: Cdp.Target.SessionID,
    waitingForDebugger: boolean,
    parentTarget?: BrowserTarget,
    waitForDebuggerOnStart = true,
  ): BrowserTarget {
    const existing = this._targets.get(sessionId);
    if (existing) {
      return existing;
    }

    const cdp = this._connection.createSession(sessionId);
    const target = new BrowserTarget(
      this,
      targetInfo,
      cdp,
      parentTarget,
      waitingForDebugger,
      this.launchParams,
      sessionId,
      this.logger,
      () => {
        this._connection.disposeSession(sessionId);
        this._detachedFromTarget(sessionId);
      },
    );
    this._targets.set(sessionId, target);
    if (parentTarget) parentTarget._children.set(targetInfo.targetId, target);

    cdp.Target.on('attachedToTarget', async event => {
      this.attachedToTarget(
        event.targetInfo,
        event.sessionId,
        // Existing child targets discovered via setAutoAttach on an already-open page report
        // waitingForDebugger: false; mark JS targets as waiting so they are attached and resumed
        // unless auto-wait is disabled (e.g. VSCodeRendererTargetManager selective filtering).
        event.waitingForDebugger
          || (waitForDebuggerOnStart && jsTypes.has(event.targetInfo.type as BrowserTargetType)),
        target,
      );
    });
    cdp.Target.on('detachedFromTarget', async event => {
      if (event.targetId) {
        this._detachedFromTarget(event.sessionId, false);
      }
    });
    if (isExtensionServiceWorker(targetInfo)) {
      cdp.Inspector.on('targetCrashed', () => {
        // An extension's service worker torn down by an extension reload is
        // reported only as a crash on its own session -- Chrome sends no
        // detachedFromTarget or targetDestroyed for it. Release it, or the dead
        // target stays in the list forever. A restarted worker is a new
        // target, so there is nothing to recover on this session. Website
        // workers and crashed pages keep their existing behavior.
        this._detachedFromTarget(sessionId, true);
      });
    }

    cdp.Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart, flatten: true });

    cdp.Network.setCacheDisabled({
      cacheDisabled: this.launchParams.disableNetworkCache,
    }).catch(err =>
      this.logger.info(LogTag.RuntimeTarget, 'Error setting network cache state', err)
    );

    // For the 'top-level' page, gather telemetry.
    if (!parentTarget) {
      this.retrieveBrowserTelemetry(cdp);
    }

    const type = targetInfo.type as BrowserTargetType;
    if (domDebuggerTypes.has(type)) this.frameModel.attached(cdp, targetInfo.targetId);
    this.serviceWorkerModel.attached(cdp);

    this._onTargetAddedEmitter.fire(target);

    // For targets that we don't report to the system, auto-resume them on our on.
    // Also for service workers: https://bugs.chromium.org/p/chromium/issues/detail?id=1281013
    if (!jsTypes.has(type) || type === BrowserTargetType.ServiceWorker) {
      target.runIfWaitingForDebugger();
    } else if (
      type === BrowserTargetType.Page && waitForDebuggerOnStart && !targetInfo.canAccessOpener
    ) {
      cdp.Page.waitForDebugger({});
    }

    return target;
  }

  private async retrieveBrowserTelemetry(cdp: Cdp.Api) {
    try {
      const info = await cdp.Browser.getVersion({});
      if (!info) {
        throw new Error('Undefined return from getVersion()');
      }

      const properties: IBrowserVersionMetrics = {
        targetCRDPVersion: info.protocolVersion,
        targetRevision: info.revision,
        targetUserAgent: info.userAgent,
        targetV8: info.jsVersion,
        targetVersion: '',
        targetProject: '',
        targetProduct: '',
      };

      this.logger.verbose(LogTag.RuntimeTarget, 'Retrieved browser information', info);

      const parts = (info.product || '').split('/');
      if (parts.length === 2) {
        // Currently response.product looks like "Chrome/65.0.3325.162" so we split the project and the actual version number
        properties.targetProject = parts[0];
        properties.targetVersion = parts[1];
      } else {
        // If for any reason that changes, we submit the entire product as-is
        properties.targetProduct = info.product;
      }

      this.telemetry.report('browserVersion', properties);
    } catch (e) {
      this.logger.warn(LogTag.RuntimeTarget, 'Error getting browser telemetry', e);
    }
  }

  async _detachedFromTarget(sessionId: string, isStillAttachedInternally = true) {
    const target = this._targets.get(sessionId);
    if (!target) {
      return;
    }

    this._targets.delete(sessionId);
    target.parentTarget?._children.delete(sessionId);

    try {
      await target._detached();
    } catch {
      // ignored -- any network error when we want to detach anyway is fine
    }

    this._onTargetRemovedEmitter.fire(target);
    if (isStillAttachedInternally) {
      this._detachedTargets.add(target.targetId);
      await this._browser.Target.detachFromTarget({ sessionId });
    }

    // When debugging an extension, an empty target list is a normal state --
    // the worker is torn down whenever it goes idle or the extension reloads,
    // and a popup closes on any focus loss -- so keep the browser and session
    // alive; new targets attach as they appear.
    const emptyIsTransient = 'extensionPath' in this.launchParams
      && this.launchParams.extensionPath;

    if (!this._targets.size && this.launchParams.request === 'launch' && !emptyIsTransient) {
      try {
        if (this.launchParams.cleanUp === 'wholeBrowser') {
          await this._browser.Browser.close({});
        } else {
          await this._browser.Target.closeTarget({ targetId: target.id() });
          this._connection.close();
        }
      } catch {
        // ignored -- any network error when we want to detach anyway is fine
      }
    }
  }

  private async _targetInfoChanged(
    targetInfo: Cdp.Target.TargetInfo,
    attemptAttach: (info: Cdp.Target.TargetInfo) => Promise<void>,
  ) {
    const targets = [...this._targets.values()].filter(t => t.targetId === targetInfo.targetId);

    // if we arent' attach, detach any existing targets and then attempt to
    // re-attach if the conditions are right.
    if (!targetInfo.attached || !targets.length) {
      if (targets.length) {
        await Promise.all(targets.map(t => this._detachedFromTarget(t.sessionId, false)));
      }

      return attemptAttach(targetInfo);
    }

    for (const target of targets) {
      target._updateFromInfo(targetInfo);
    }

    // fire name changes for everyone since this might have caused a duplicate
    // title that we want to disambiguate.
    for (const target of this._targets.values()) {
      if (target.targetId !== targetInfo.targetId) {
        target._onNameChangedEmitter.fire();
      }
    }
  }
}
