/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { stub } from 'sinon';
import Cdp from '../cdp/api';
import Connection from '../cdp/connection';
import { NullTransport } from '../cdp/nullTransport';
import { CdpProtocol } from '../cdp/protocol';
import { DebugType } from '../common/contributionUtils';
import { ILogger, LogTag } from '../common/logging';
import { Logger } from '../common/logging/logger';
import { upcastPartial } from '../common/objUtils';
import { getDeferred } from '../common/promiseUtil';
import { IRenameProvider, RenameMapping } from '../common/sourceMaps/renameProvider';
import { ISourcePathResolver } from '../common/sourcePathResolver';
import {
  AnyLaunchConfiguration,
  edgeLaunchConfigDefaults,
  extensionHostConfigDefaults,
} from '../configuration';
import Dap from '../dap/api';
import * as errors from '../dap/errors';
import { ITarget } from '../targets/targets';
import { NullTelemetryReporter } from '../telemetry/nullTelemetryReporter';
import { ShutdownOrder, ShutdownParticipants } from '../ui/shutdownParticipants';
import { BreakpointManager } from './breakpoints';
import { IEvaluator } from './evaluator';
import { IExceptionPauseService } from './exceptionPauseService';
import { ScriptSkipper } from './scriptSkipper/implementation';
import { SmartStepper } from './smartStepping';
import { SourceContainer } from './sourceContainer';
import { maxRecoveryBreakpoints } from './stepRecovery';
import { Thread } from './threads';

describe('Thread execution contexts', () => {
  const contextId = 1;
  const authScript = 'http://localhost/auth.js';
  let transport: NullTransport;
  let connection: Connection;
  let container: SourceContainer;
  let thread: Thread;
  let drained: ReturnType<typeof getDeferred<void>>;

  beforeEach(() => {
    transport = new NullTransport();
    connection = new Connection(transport, Logger.null, new NullTelemetryReporter());
    const shutdown = new ShutdownParticipants();
    drained = getDeferred<void>();
    shutdown.register(ShutdownOrder.ExecutionContexts, () => drained.promise);
    const dap = upcastPartial<Dap.Api>({ loadedSource: stub(), thread: stub() });
    const config = {
      ...edgeLaunchConfigDefaults,
      sourceMaps: false,
      enableContentValidation: true,
    };
    container = new SourceContainer(
      dap,
      upcastPartial({}),
      Logger.null,
      config,
      upcastPartial({}),
      upcastPartial<ISourcePathResolver>({ urlToAbsolutePath: async () => undefined }),
      upcastPartial<ScriptSkipper>({
        setSourceContainer: stub(),
        initializeSkippingValueForSource: stub(),
      }),
      upcastPartial({}),
      upcastPartial({}),
    );
    thread = new Thread(
      container,
      connection.rootSession(),
      dap,
      upcastPartial<ITarget>({ initialize: stub(), scriptUrlToUrl: url => url }),
      upcastPartial({}),
      Logger.null,
      upcastPartial({}),
      upcastPartial({}),
      config,
      upcastPartial<BreakpointManager>({ executionContextWasCleared: stub() }),
      upcastPartial({}),
      upcastPartial<IExceptionPauseService>({ apply: stub() }),
      upcastPartial({}),
      shutdown,
      {},
    );
  });

  afterEach(() => connection.close());

  const announceContext = (uniqueId: string) => {
    const params: Cdp.Runtime.ExecutionContextCreatedEvent = {
      context: { id: contextId, uniqueId, name: '', origin: '' },
    };
    transport.injectMessage({ method: 'Runtime.executionContextCreated', params });
  };

  const announceScript = (scriptId: string, url: string) => {
    const params: Cdp.Debugger.ScriptParsedEvent = {
      scriptId,
      url,
      startLine: 0,
      startColumn: 0,
      endLine: 100,
      endColumn: 0,
      executionContextId: contextId,
      hash: url,
      buildId: '',
    };
    transport.injectMessage({ method: 'Debugger.scriptParsed', params });
  };

  it('maps paused locations to the new script when a navigation reuses both CDP IDs', async () => {
    const previousPage = 'https://example.com/authorize';
    const location = { scriptId: '8', lineNumber: 72, columnNumber: 21 };
    announceContext('before');
    announceScript(location.scriptId, previousPage);
    expect((await thread.rawLocationToUiLocation(location))?.source.url).to.equal(previousPage);

    const cleanup = thread._executionContextsCleared();
    announceContext('after');
    announceScript(location.scriptId, authScript);

    const resolved = await thread.rawLocationToUiLocation(location);
    expect(resolved?.source.url).to.equal(authScript);
    expect(resolved).to.include({ lineNumber: 72, columnNumber: 21 });

    drained.resolve();
    await cleanup;
    expect((await thread.rawLocationToUiLocation(location))?.source).to.equal(resolved?.source);
  });

  it('keeps the new script on a shared source when an old context finishes cleanup', async () => {
    announceContext('before');
    announceScript('8', authScript);
    const source = await container.getScriptById('8')?.source;

    const cleanup = thread._executionContextsCleared();
    announceContext('after');
    announceScript('9', authScript);
    expect(await container.getScriptById('9')?.source).to.equal(source);
    drained.resolve();
    await cleanup;

    expect(container.getSourceByOriginalUrl(authScript)).to.equal(source);
    expect(source?.scripts.map(script => script.scriptId)).to.deep.equal(['9']);
    expect(container.getScriptById('8')).to.be.undefined;
  });
});

describe('Thread enableNetworking', () => {
  const createThread = (config: AnyLaunchConfiguration) => {
    const transport = new NullTransport();
    const connection = new Connection(transport, Logger.null, new NullTelemetryReporter());
    const shutdown = new ShutdownParticipants();
    const dap = upcastPartial<Dap.Api>({ loadedSource: stub(), thread: stub() });
    const container = new SourceContainer(
      dap,
      upcastPartial({}),
      Logger.null,
      config,
      upcastPartial({}),
      upcastPartial<ISourcePathResolver>({ urlToAbsolutePath: async () => undefined }),
      upcastPartial<ScriptSkipper>({
        setSourceContainer: stub(),
        initializeSkippingValueForSource: stub(),
      }),
      upcastPartial({}),
      upcastPartial({}),
    );
    const thread = new Thread(
      container,
      connection.rootSession(),
      dap,
      upcastPartial<ITarget>({ initialize: stub(), scriptUrlToUrl: url => url }),
      upcastPartial({}),
      Logger.null,
      upcastPartial({}),
      upcastPartial({}),
      config,
      upcastPartial<BreakpointManager>({ executionContextWasCleared: stub() }),
      upcastPartial({}),
      upcastPartial<IExceptionPauseService>({ apply: stub() }),
      upcastPartial({}),
      shutdown,
      {},
    );
    return { transport, connection, thread };
  };

  it('rejects without calling Network.enable for extensionHost sessions', async () => {
    const { transport, connection, thread } = createThread({
      ...extensionHostConfigDefaults,
      type: DebugType.ExtensionHost,
    });
    const sentMethods: string[] = [];
    transport.onDidSendEmitter.event(msg => {
      if ('method' in msg && msg.method) {
        sentMethods.push(msg.method);
      }
    });

    let err: unknown;
    try {
      await thread.enableNetworking({ mirrorEvents: [] });
    } catch (e) {
      err = e;
    }

    expect(err).to.deep.equal(errors.networkingNotAvailable());
    expect(sentMethods).to.not.include('Network.enable');
    connection.close();
  });

  it('calls Network.enable for non-extensionHost sessions', async () => {
    const { transport, connection, thread } = createThread(edgeLaunchConfigDefaults);
    const sentMethods: string[] = [];
    transport.onDidSendEmitter.event(msg => {
      if ('id' in msg && 'method' in msg && msg.id !== undefined) {
        sentMethods.push(msg.method!);
        queueMicrotask(() => {
          transport.injectMessage({ id: msg.id!, result: {} });
        });
      }
    });

    const result = await thread.enableNetworking({ mirrorEvents: [] });
    expect(result).to.deep.equal({});
    expect(sentMethods).to.include('Network.enable');
    connection.close();
  });
});

describe('Thread interrupted steps', () => {
  const location = (scriptId: string, lineNumber: number, columnNumber = 0) => ({
    scriptId,
    lineNumber,
    columnNumber,
  });

  const frame = (scriptId: string, lineNumber: number): Cdp.Debugger.CallFrame => ({
    callFrameId: `${scriptId}:${lineNumber}`,
    functionName: '',
    functionLocation: location(scriptId, 0),
    location: location(scriptId, lineNumber),
    url: `file:///${scriptId}.js`,
    scopeChain: [],
    this: { type: 'undefined' },
  });

  async function setup(breakLocationCount = 2) {
    const transport = new NullTransport();
    const connection = new Connection(transport, Logger.null, new NullTelemetryReporter());
    const stopped: Dap.StoppedEventParams[] = [];
    const dap = upcastPartial<Dap.Api>({
      loadedSource: stub(),
      thread: stub(),
      stopped: params => {
        stopped.push(params);
      },
    });
    const config = { ...edgeLaunchConfigDefaults, sourceMaps: false };
    const container = new SourceContainer(
      dap,
      upcastPartial({}),
      Logger.null,
      config,
      upcastPartial({}),
      upcastPartial<ISourcePathResolver>({ urlToAbsolutePath: async () => undefined }),
      upcastPartial<ScriptSkipper>({
        setSourceContainer: stub(),
        initializeSkippingValueForSource: stub(),
      }),
      upcastPartial({}),
      upcastPartial({}),
    );
    const logger = upcastPartial<ILogger>({ info: stub(), verbose: stub() });
    const thread = new Thread(
      container,
      connection.rootSession(),
      dap,
      upcastPartial<ITarget>({
        initialize: stub(),
        scriptUrlToUrl: url => url,
        supportsCustomBreakpoints: () => false,
      }),
      upcastPartial<IRenameProvider>({
        provideOnStackframe: async () =>
          upcastPartial<RenameMapping>({ getOriginalName: () => undefined }),
      }),
      logger,
      upcastPartial<IEvaluator>({ setReturnedValue: stub() }),
      upcastPartial({}),
      config,
      upcastPartial<BreakpointManager>({
        isEntrypointBreak: ids => ids.includes('entry'),
        disableEntrypointBreaks: async () => undefined,
        shouldPauseAt: async (_event, ids) => !ids.length,
        registerBreakpointsHit: stub(),
      }),
      upcastPartial({}),
      upcastPartial<IExceptionPauseService>({ apply: stub() }),
      upcastPartial<SmartStepper>({ getSmartStepDirection: async () => undefined }),
      new ShutdownParticipants(),
      {},
    );
    thread.dapInitialized();

    const sent: CdpProtocol.ICommand[] = [];
    transport.onDidSendEmitter.event(msg => {
      const request = msg as CdpProtocol.ICommand;
      sent.push(request);
      let result: object = {};
      if (request.method === 'Debugger.getPossibleBreakpoints') {
        const { restrictToFunction } = request.params as Cdp.Debugger.GetPossibleBreakpointsParams;
        result = {
          locations: restrictToFunction
            ? Array.from({ length: breakLocationCount }, (_, i) => location('main', i + 1))
            : [],
        };
      } else if (request.method === 'Debugger.setBreakpoint') {
        const params = request.params as Cdp.Debugger.SetBreakpointParams;
        result = { breakpointId: `recover:${params.location.lineNumber}` };
      }
      queueMicrotask(() => transport.injectMessage({ id: request.id!, result }));
    });
    const takeSent = () => sent.splice(0).map(m => m.method);
    const pause = (hitBreakpoints: string[], callFrames: Cdp.Debugger.CallFrame[]) =>
      (
        thread as unknown as { _onPaused(event: Cdp.Debugger.PausedEvent): Promise<void> }
      )._onPaused({ reason: 'other', hitBreakpoints, callFrames });

    return { thread, stopped, pause, takeSent, logger, close: () => connection.close() };
  }

  /** Pauses in `main`, called by `entry`, and starts a step over. */
  async function stepOverInMain(breakLocationCount?: number) {
    const t = await setup(breakLocationCount);
    await t.pause([], [frame('main', 1), frame('entry', 1)]);
    await t.thread.stepOver();
    t.stopped.length = 0;
    t.takeSent();
    return t;
  }

  it('finishes a step over which was cancelled by an entry breakpoint', async () => {
    const { pause, takeSent, stopped, close } = await stepOverInMain();

    // The loader frame between the module and `main` gets no breakpoints.
    await pause(['entry'], [frame('mod', 0), frame('main', 1), frame('entry', 1)]);
    expect(takeSent()).to.deep.equal([
      'Debugger.getPossibleBreakpoints',
      'Debugger.getPossibleBreakpoints',
      'Debugger.setBreakpoint',
      'Debugger.setBreakpoint',
      'Debugger.resume',
    ]);

    // The same function further down the stack, as in recursion, doesn't count.
    await pause(['recover:2'], [frame('main', 2), frame('main', 1), frame('entry', 1)]);
    expect(takeSent()).to.deep.equal(['Debugger.resume']);
    expect(stopped).to.be.empty;

    await pause(['recover:2'], [frame('main', 2), frame('entry', 1)]);
    expect(takeSent()).to.include('Debugger.removeBreakpoint');
    expect(stopped.map(s => s.reason)).to.deep.equal(['step']);

    close();
  });

  it('does not recover when paused on an unrelated stack', async () => {
    const { pause, takeSent, close } = await stepOverInMain();

    // For example, another async function continuing during the step.
    await pause(['entry'], [frame('mod', 0), frame('other', 1)]);
    expect(takeSent()).to.deep.equal(['Debugger.resume']);

    close();
  });

  it('does not recover in a function with too many break locations', async () => {
    const { pause, takeSent, logger, close } = await stepOverInMain(maxRecoveryBreakpoints + 1);

    await pause(['entry'], [frame('mod', 0), frame('main', 1), frame('entry', 1)]);
    expect(takeSent()).to.deep.equal(['Debugger.getPossibleBreakpoints', 'Debugger.resume']);
    expect(
      (logger.info as ReturnType<typeof stub>).calledWithMatch(
        LogTag.Runtime,
        'Skipping step recovery: too many break locations in frame',
      ),
    ).to.be.true;

    close();
  });

  it('updates V8 and evaluator return value in setReturnValue', async () => {
    const transport = new NullTransport();
    const connection = new Connection(transport, Logger.null, new NullTelemetryReporter());
    const evaluate = stub().resolves({
      result: { type: 'number', value: 99, description: '99' },
    });
    const setReturnedValue = stub();
    const container = new SourceContainer(
      upcastPartial<Dap.Api>({ loadedSource: stub() }),
      upcastPartial({}),
      Logger.null,
      { ...edgeLaunchConfigDefaults, sourceMaps: false },
      upcastPartial({}),
      upcastPartial<ISourcePathResolver>({ urlToAbsolutePath: async () => undefined }),
      upcastPartial<ScriptSkipper>({
        setSourceContainer: stub(),
        initializeSkippingValueForSource: stub(),
      }),
      upcastPartial({}),
      upcastPartial({}),
    );
    const thread = new Thread(
      container,
      connection.rootSession(),
      upcastPartial<Dap.Api>({
        loadedSource: stub(),
        thread: stub(),
        stopped: stub(),
        continued: stub(),
      }),
      upcastPartial<ITarget>({
        initialize: stub(),
        scriptUrlToUrl: url => url,
        supportsCustomBreakpoints: () => false,
      }),
      upcastPartial<IRenameProvider>({
        provideOnStackframe: async () =>
          upcastPartial<RenameMapping>({ getOriginalName: () => undefined }),
      }),
      Logger.null,
      upcastPartial<IEvaluator>({
        evaluate,
        setReturnedValue,
        hasReturnValue: true,
      }),
      upcastPartial({}),
      { ...edgeLaunchConfigDefaults, sourceMaps: false },
      upcastPartial<BreakpointManager>({
        isEntrypointBreak: () => false,
        disableEntrypointBreaks: async () => undefined,
        shouldPauseAt: async () => true,
        registerBreakpointsHit: stub(),
      }),
      upcastPartial({}),
      upcastPartial<IExceptionPauseService>({ apply: stub() }),
      upcastPartial<SmartStepper>({ getSmartStepDirection: async () => undefined }),
      new ShutdownParticipants(),
      {},
    );
    thread.dapInitialized();

    const sent: CdpProtocol.ICommand[] = [];
    transport.onDidSendEmitter.event(msg => {
      const request = msg as CdpProtocol.ICommand;
      sent.push(request);
      const result =
        request.method === 'Runtime.getProperties' || request.method === 'Runtime.callFunctionOn'
          ? { result: [] }
          : {};
      queueMicrotask(() => transport.injectMessage({ id: request.id!, result }));
    });

    const pausedEvent: Cdp.Debugger.PausedEvent = {
      reason: 'other',
      hitBreakpoints: [],
      callFrames: [{
        callFrameId: 'cf-top',
        functionName: 'fn',
        functionLocation: { scriptId: 's1', lineNumber: 0, columnNumber: 0 },
        location: { scriptId: 's1', lineNumber: 2, columnNumber: 0 },
        url: 'file:///fn.js',
        scopeChain: [{ type: 'local', object: { type: 'object', objectId: 'scope-0' } }],
        this: { type: 'undefined' },
        returnValue: { type: 'number', value: 1, description: '1' },
      }],
    };
    await (
      thread as unknown as { _onPaused(event: Cdp.Debugger.PausedEvent): Promise<void> }
    )._onPaused(pausedEvent);

    const initialStack = (await thread.stackTrace({ threadId: thread.id })) as Dap.StackTraceResult;
    await thread.scopes({ frameId: initialStack.stackFrames[0].id });

    const result = await thread.setReturnValue(' { a: 99 }  ');
    expect(result.value).to.equal('99');
    expect(evaluate.firstCall.args[0]).to.deep.equal({
      expression: '({ a: 99 }\n)',
      callFrameId: 'cf-top',
      includeCommandLineAPI: true,
      generatePreview: true,
    });
    const setReturnCmd = sent.find(c => c.method === 'Debugger.setReturnValue');
    expect(setReturnCmd?.params).to.deep.equal({ newValue: { value: 99 } });
    expect(setReturnedValue.calledWithExactly({ type: 'number', value: 99, description: '99' })).to
      .be.true;
    expect(pausedEvent.callFrames[0].returnValue).to.deep.equal({
      type: 'number',
      value: 99,
      description: '99',
    });

    const emptyErr = await thread.setReturnValue('   ').then(() => undefined, (e: Error) => e);
    expect(emptyErr?.message).to.contain('Cannot set an empty value');

    await thread.setReturnValue('function named() {}');
    expect(evaluate.secondCall.args[0].expression).to.equal('(function named() {}\n)');

    await thread.refreshStackTrace();
    const refreshedStack = (await thread.stackTrace({
      threadId: thread.id,
    })) as Dap.StackTraceResult;
    const refreshedScopes = (await thread.scopes({
      frameId: refreshedStack.stackFrames[0].id,
    })) as Dap.ScopesResult;
    const vars = await thread.pausedVariables()!.getVariables({
      variablesReference: refreshedScopes.scopes[0].variablesReference,
    });
    expect(vars.find(v => v.name === 'Return value')?.value).to.equal('99');

    await thread.pausedVariables()!.setVariable({
      variablesReference: refreshedScopes.scopes[0].variablesReference,
      name: 'Return value',
      value: '$returnValue + 1',
    });
    expect(evaluate.thirdCall.args[0].expression).to.equal('($returnValue + 1\n)');

    connection.close();
  });
});
