/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fs } from 'fs';
import { basename, join } from 'path';
import { SinonSpy, stub } from 'sinon';
import * as vscode from 'vscode';
import { gunzipSync } from 'zlib';
import { Commands, DebugType, runCommand } from '../../common/contributionUtils';
import { DisposableList } from '../../common/disposable';
import { EventEmitter } from '../../common/events';
import { delay } from '../../common/promiseUtil';
import Dap from '../../dap/api';
import { createFileTree } from '../createFileTree';
import { ITestHandle, NodeTestHandle, testFixturesDir, testWorkspace } from '../test';
import { eventuallyOk, itIntegrates } from '../testIntegrationUtils';

describe('profiling', () => {
  const cwd = join(testWorkspace, 'simpleNode');
  const script = join(cwd, 'profilePlayground.js');
  let createQuickPick: SinonSpy;
  let acceptQuickPick: EventEmitter<void>;

  const assertValidOutputFile = async (file: string) => {
    const contents = await fs.readFile(file, 'utf-8');
    expect(() => JSON.parse(contents)).to.not.throw(
      undefined,
      'expected to be valid JSON: ' + contents,
    );
  };

  const getFrameId = async (threadId: number, handle: ITestHandle) =>
    (await handle.dap.stackTrace({ threadId })).stackFrames[0].id;

  beforeEach(() => {
    const original = vscode.window.createQuickPick;
    createQuickPick = stub(vscode.window, 'createQuickPick').callsFake(() => {
      const picker = original();
      acceptQuickPick = new EventEmitter<void>();
      stub(picker, 'onDidAccept').callsFake(acceptQuickPick.event);
      return picker;
    });
  });

  afterEach(() => {
    createQuickPick.restore();
  });

  describe('console', () => {
    itIntegrates('works', async ({ r }) => {
      createFileTree(testFixturesDir, {
        'test.js': ['console.profile("some-profile");', 'console.profileEnd("some-profile");'],
      });
      const handle = await r.runScript('test.js', {
        __workspaceFolder: testFixturesDir,
      });

      handle.load();
      await handle.dap.once('terminated');
      await eventuallyOk(() =>
        assertValidOutputFile(join(testFixturesDir, 'some-profile.cpuprofile'))
      );
    });
  });

  const setBreakpointsAndWaitForVerification = async (
    handle: NodeTestHandle,
    bps: Dap.SetBreakpointsParams,
  ) => {
    const r = await handle.dap.setBreakpoints(bps);

    return await Promise.all(
      r.breakpoints.map(async bp => {
        if (bp.verified) {
          return bp;
        }

        return (
          await handle.dap.once(
            'breakpoint',
            ev => ev.breakpoint.id === bp.id && ev.breakpoint.verified,
          )
        ).breakpoint;
      }),
    );
  };

  describe('cpu-profiling', () => {
    itIntegrates('cpu sanity test', async ({ r }) => {
      await r.initialize;

      const handle = await r.runScript(script);
      handle.load();
      const startedEvent = handle.dap.once('profileStarted');
      await handle.dap.startProfile({ type: 'cpu' });
      await delay(300);
      await handle.dap.stopProfile({});
      await assertValidOutputFile((await startedEvent).file);
    });

    describe('breakpoints', () => {
      itIntegrates('continues if was paused on start', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        await handle.load();
        handle.log(
          await setBreakpointsAndWaitForVerification(handle, {
            source: { path: script },
            breakpoints: [{ line: 21, column: 1 }],
          }),
        );

        handle.log(await handle.dap.once('stopped'));
        const continued = handle.dap.once('continued');
        const output = handle.dap.once('output');
        await handle.dap.startProfile({ type: 'cpu' });
        handle.log(await continued);
        handle.log(await output); // make sure it *actually* continued
        handle.assertLog();
      });

      itIntegrates('continues if was paused on start with debugger domain', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        await handle.load();
        const stopped = handle.dap.once('stopped');
        handle.log(
          await setBreakpointsAndWaitForVerification(handle, {
            source: { path: script },
            breakpoints: [{ line: 21, column: 1 }],
          }),
        );

        handle.log(await stopped);
        const continued = handle.dap.once('continued');
        const output = handle.dap.once('output');
        await handle.dap.startProfile({ type: 'cpu', stopAtBreakpoint: [-1] });
        handle.log(await continued);
        handle.log(await output); // make sure it *actually* continued
        handle.assertLog();
      });

      itIntegrates('unverifies and reverifies', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        await handle.load();
        handle.log(
          await setBreakpointsAndWaitForVerification(handle, {
            source: { path: script },
            breakpoints: [{ line: 6, column: 1 }],
          }),
          undefined,
          [],
        );

        await delay(0);

        const logfn = stub().callsFake(data => handle.log(data, undefined, []));
        handle.dap.on('breakpoint', logfn);

        await handle.dap.startProfile({ type: 'cpu' });
        await eventuallyOk(() => expect(logfn.callCount).to.gte(1), 2000);
        await handle.dap.stopProfile({});
        await eventuallyOk(() => expect(logfn.callCount).to.gte(2), 2000);
        handle.assertLog();
      });

      itIntegrates('does not unverify target breakpoint', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        await handle.load();
        const breakpoints = handle.log(
          await setBreakpointsAndWaitForVerification(handle, {
            source: { path: script },
            breakpoints: [
              { line: 6, column: 1 },
              { line: 17, column: 1 },
            ],
          }),
          undefined,
          [],
        );

        await delay(0);

        const logfn = stub().callsFake(data => handle.log(data, undefined, []));
        handle.dap.on('breakpoint', logfn);

        await handle.dap.startProfile({
          type: 'cpu',
          stopAtBreakpoint: [breakpoints[1].id],
        });
        await eventuallyOk(() => expect(logfn.callCount).to.gte(1));
        await handle.dap.stopProfile({});
        await eventuallyOk(() => expect(logfn.callCount).to.gte(2));
        handle.assertLog();
      });

      itIntegrates('runs until a breakpoint is hit', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        const { breakpoints } = await handle.dap.setBreakpoints({
          source: { path: script },
          breakpoints: [
            { line: 20, column: 1 }, // entry bp to let us set the timeout
            { line: 17, column: 1 }, // inside the "noop" function
          ],
        });

        await handle.load();

        const startedEvent = handle.dap.once('profileStarted');

        // Wait for the pause, and call noop after a second which will hit the BP
        const stopped = await handle.dap.once('stopped');
        await handle.dap.evaluate({
          expression: 'setTimeout(noop, 1000)',
          context: 'repl',
          frameId: await getFrameId(stopped.threadId!, handle),
        });

        // Start a profile
        await handle.dap.startProfile({
          type: 'cpu',
          stopAtBreakpoint: [breakpoints[1].id!],
        });

        // We should hit the breakpoint, stop the profile, and re-verify the first breakpoint.
        const paused = handle.dap.once('stopped');
        const profileFinished = handle.dap.once('profilerStateUpdate');
        const breakpointReenabled = handle.dap.once(
          'breakpoint',
          evt => evt.breakpoint.id === breakpoints[0].id && evt.breakpoint.verified,
        );
        handle.log(await paused, 'paused event');
        handle.log(await profileFinished, 'finished profile');
        handle.log(await breakpointReenabled, 'reenabled breakpoint', []);
        await assertValidOutputFile((await startedEvent).file);
        handle.assertLog();
      });
    });

    describe('ui', () => {
      afterEach(async () => {
        await vscode.debug.stopDebugging();
      });

      const pickTermination = async (session: vscode.DebugSession, labelRe: RegExp) => {
        vscode.commands.executeCommand(Commands.StartProfile, session.id);

        // we skip this step while "cpu" is the only profile:
        const typePicker = await eventuallyOk(() => {
          expect(createQuickPick.callCount).to.equal(1);
          const picker: vscode.QuickPick<vscode.QuickPickItem> =
            createQuickPick.getCall(0).returnValue;
          expect(picker.items).to.not.be.empty;
          return picker;
        }, 2000);

        typePicker.selectedItems = typePicker.items.filter(i => /CPU/i.test(i.label));
        acceptQuickPick.fire();

        const terminationPicker = await eventuallyOk(() => {
          expect(createQuickPick.callCount).to.equal(2);
          const picker: vscode.QuickPick<vscode.QuickPickItem> =
            createQuickPick.getCall(0).returnValue;
          expect(picker.items).to.not.be.empty;
          return picker;
        }, 2000);

        terminationPicker.selectedItems = terminationPicker.items.filter(i =>
          labelRe.test(i.label)
        );
        acceptQuickPick.fire();
      };

      // todo: renable after 1.49, fails in CI right now
      it.skip('allows picking breakpoints', async () => {
        vscode.debug.addBreakpoints([
          new vscode.SourceBreakpoint(
            new vscode.Location(vscode.Uri.file(script), new vscode.Position(19, 0)),
          ),
          new vscode.SourceBreakpoint(
            new vscode.Location(vscode.Uri.file(script), new vscode.Position(5, 0)),
          ),
          new vscode.SourceBreakpoint(
            new vscode.Location(vscode.Uri.file(script + '.foo'), new vscode.Position(0, 0)),
          ),
        ]);

        after(() => {
          vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
        });

        vscode.debug.startDebugging(undefined, {
          type: DebugType.Node,
          request: 'launch',
          name: 'test',
          program: script,
        });

        const session = await new Promise<vscode.DebugSession>(resolve =>
          vscode.debug.onDidStartDebugSession(s =>
            '__pendingTargetId' in s.configuration ? resolve(s) : undefined
          )
        );

        await pickTermination(session, /breakpoint/i);

        const breakpointPicker = await eventuallyOk(() => {
          expect(createQuickPick.callCount).to.equal(2);
          const picker: vscode.QuickPick<vscode.QuickPickItem> =
            createQuickPick.getCall(1).returnValue;
          expect(picker.items.length).to.be.greaterThan(0, 'expected to have picker items');
          return picker;
        }, 5000);

        expect(breakpointPicker.items).to.containSubset([
          {
            description: 'for (let i = 0; i < 10; i++) {',
            label: 'testWorkspace/simpleNode/profilePlayground.js:6:16',
          },
          {
            description: 'setInterval(() => {',
            label: 'testWorkspace/simpleNode/profilePlayground.js:20:1',
          },
        ]);

        breakpointPicker.dispose();
      });

      it('sets substate correctly', async () => {
        const disposable = new DisposableList();
        disposable.push(
          vscode.commands.registerCommand('js-debug.test.callback', () => undefined),
        );

        vscode.debug.startDebugging(undefined, {
          type: DebugType.Node,
          request: 'launch',
          name: 'test',
          program: script,
        });

        const session = await new Promise<vscode.DebugSession>(resolve =>
          vscode.debug.onDidStartDebugSession(s =>
            '__pendingTargetId' in s.configuration ? resolve(s) : undefined
          )
        );

        await runCommand(vscode.commands, Commands.StartProfile, {
          sessionId: session.id,
          type: 'cpu',
          termination: { type: 'manual' },
        });

        await eventuallyOk(() => expect(session.name).to.contain('Profiling'), 2000);
        await runCommand(vscode.commands, Commands.StopProfile, session.id);
        await eventuallyOk(() => expect(session.name).to.not.contain('Profiling'), 2000);
        disposable.dispose();
      });

      it('works with pure command API', async () => {
        const callback = stub();
        const disposable = new DisposableList();
        disposable.push(vscode.commands.registerCommand('js-debug.test.callback', callback));

        vscode.debug.startDebugging(undefined, {
          type: DebugType.Node,
          request: 'launch',
          name: 'test',
          program: script,
        });

        const session = await new Promise<vscode.DebugSession>(resolve =>
          vscode.debug.onDidStartDebugSession(s =>
            '__pendingTargetId' in s.configuration ? resolve(s) : undefined
          )
        );

        await runCommand(vscode.commands, Commands.StartProfile, {
          sessionId: session.id,
          type: 'cpu',
          termination: { type: 'manual' },
          onCompleteCommand: 'js-debug.test.callback',
        });

        await delay(1000);

        await runCommand(vscode.commands, Commands.StopProfile, session.id);

        const args = await eventuallyOk(() => {
          expect(callback.called).to.be.true;
          return callback.getCall(0).args[0];
        }, 2000);

        expect(() => JSON.parse(args.contents)).to.not.throw;
        expect(args.basename).to.match(/\.cpuprofile$/);
        disposable.dispose();
      });

      it('profiles from launch', async function() {
        this.timeout(20 * 1000); // 20 seconds timeout
        vscode.debug.startDebugging(undefined, {
          type: DebugType.Node,
          request: 'launch',
          name: 'test',
          program: script,
          profileStartup: true,
        });

        const session = await new Promise<vscode.DebugSession>(resolve =>
          vscode.debug.onDidStartDebugSession(s =>
            '__pendingTargetId' in s.configuration ? resolve(s) : undefined
          )
        );

        await eventuallyOk(() => expect(session.name).to.contain('Profiling'), 2000);
        await runCommand(vscode.commands, Commands.StopProfile, session.id);
        await eventuallyOk(() => expect(session.name).to.not.contain('Profiling'), 2000);
      });
    });
  });

  describe('heap-profiling', () => {
    itIntegrates('heap sanity test', async ({ r }) => {
      await r.initialize;

      const handle = await r.runScript(script);
      handle.load();
      const startedEvent = handle.dap.once('profileStarted');
      await handle.dap.startProfile({ type: 'heap' });
      await delay(300);
      await handle.dap.stopProfile({});
      await assertValidOutputFile((await startedEvent).file);
    });

    describe('breakpoints', () => {
      itIntegrates('continues if was paused on start', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        await handle.load();
        const stopped = handle.dap.once('stopped');
        handle.log(
          await setBreakpointsAndWaitForVerification(handle, {
            source: { path: script },
            breakpoints: [{ line: 21, column: 1 }],
          }),
        );

        handle.log(await stopped);
        const continued = handle.dap.once('continued');
        const output = handle.dap.once('output');
        await handle.dap.startProfile({ type: 'heap' });
        handle.log(await continued);
        handle.log(await output); // make sure it *actually* continued
        handle.assertLog();
      });

      itIntegrates('continues if was paused on start with debugger domain', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        await handle.load();
        const stopped = handle.dap.once('stopped');
        handle.log(
          await setBreakpointsAndWaitForVerification(handle, {
            source: { path: script },
            breakpoints: [{ line: 21, column: 1 }],
          }),
        );

        handle.log(await stopped);
        const continued = handle.dap.once('continued');
        const output = handle.dap.once('output');
        await handle.dap.startProfile({ type: 'heap', stopAtBreakpoint: [-1] });
        handle.log(await continued);
        handle.log(await output); // make sure it *actually* continued
        handle.assertLog();
      });

      itIntegrates('unverifies and reverifies', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        await handle.load();
        handle.log(
          await setBreakpointsAndWaitForVerification(handle, {
            source: { path: script },
            breakpoints: [{ line: 6, column: 1 }],
          }),
          undefined,
          [],
        );

        await delay(0);

        const logfn = stub().callsFake(data => handle.log(data, undefined, []));
        handle.dap.on('breakpoint', logfn);

        await handle.dap.startProfile({ type: 'heap' });
        await eventuallyOk(() => expect(logfn.callCount).to.gte(1), 2000);
        await handle.dap.stopProfile({});
        await eventuallyOk(() => expect(logfn.callCount).to.gte(2), 2000);
        handle.assertLog();
      });

      itIntegrates('does not unverify target breakpoint', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        await handle.load();
        const breakpoints = handle.log(
          await setBreakpointsAndWaitForVerification(handle, {
            source: { path: script },
            breakpoints: [
              { line: 6, column: 1 },
              { line: 17, column: 1 },
            ],
          }),
          undefined,
          [],
        );

        await delay(0);

        const logfn = stub().callsFake(data => handle.log(data, undefined, []));
        handle.dap.on('breakpoint', logfn);

        await handle.dap.startProfile({
          type: 'heap',
          stopAtBreakpoint: [breakpoints[1].id],
        });
        await eventuallyOk(() => expect(logfn.callCount).to.gte(1));
        await handle.dap.stopProfile({});
        await eventuallyOk(() => expect(logfn.callCount).to.gte(2));
        handle.assertLog();
      });

      itIntegrates('runs until a breakpoint is hit', async ({ r }) => {
        await r.initialize;

        const handle = await r.runScript(script);
        const { breakpoints } = await handle.dap.setBreakpoints({
          source: { path: script },
          breakpoints: [
            { line: 20, column: 1 }, // entry bp to let us set the timeout
            { line: 17, column: 1 }, // inside the "noop" function
          ],
        });

        await handle.load();

        const startedEvent = handle.dap.once('profileStarted');

        // Wait for the pause, and call noop after a second which will hit the BP
        const stopped = await handle.dap.once('stopped');
        await handle.dap.evaluate({
          expression: 'setTimeout(noop, 1000)',
          context: 'repl',
          frameId: await getFrameId(stopped.threadId!, handle),
        });

        // Start a profile
        await handle.dap.startProfile({
          type: 'heap',
          stopAtBreakpoint: [breakpoints[1].id!],
        });

        // We should hit the breakpoint, stop the profile, and re-verify the first breakpoint.
        const paused = handle.dap.once('stopped');
        const profileFinished = handle.dap.once('profilerStateUpdate');
        const breakpointReenabled = handle.dap.once(
          'breakpoint',
          evt => evt.breakpoint.id === breakpoints[0].id && evt.breakpoint.verified,
        );
        handle.log(await paused, 'paused event');
        handle.log(await profileFinished, 'finished profile');
        handle.log(await breakpointReenabled, 'reenabled breakpoint', []);
        await assertValidOutputFile((await startedEvent).file);
        handle.assertLog();
      });
    });

    describe('ui', () => {
      afterEach(async () => {
        await vscode.debug.stopDebugging();
      });

      const pickTermination = async (session: vscode.DebugSession, labelRe: RegExp) => {
        vscode.commands.executeCommand(Commands.StartProfile, session.id);

        // we skip this step while "heap" is the only profile:
        const typePicker = await eventuallyOk(() => {
          expect(createQuickPick.callCount).to.equal(1);
          const picker: vscode.QuickPick<vscode.QuickPickItem> =
            createQuickPick.getCall(0).returnValue;
          expect(picker.items).to.not.be.empty;
          return picker;
        }, 2000);

        typePicker.selectedItems = typePicker.items.filter(i => /heap/i.test(i.label));
        acceptQuickPick.fire();

        const terminationPicker = await eventuallyOk(() => {
          expect(createQuickPick.callCount).to.equal(2);
          const picker: vscode.QuickPick<vscode.QuickPickItem> =
            createQuickPick.getCall(0).returnValue;
          expect(picker.items).to.not.be.empty;
          return picker;
        }, 2000);

        terminationPicker.selectedItems = terminationPicker.items.filter(i =>
          labelRe.test(i.label)
        );
        acceptQuickPick.fire();
      };

      // todo: renable after 1.49, fails in CI right now
      it.skip('allows picking breakpoints', async () => {
        vscode.debug.addBreakpoints([
          new vscode.SourceBreakpoint(
            new vscode.Location(vscode.Uri.file(script), new vscode.Position(19, 0)),
          ),
          new vscode.SourceBreakpoint(
            new vscode.Location(vscode.Uri.file(script), new vscode.Position(5, 0)),
          ),
          new vscode.SourceBreakpoint(
            new vscode.Location(vscode.Uri.file(script + '.foo'), new vscode.Position(0, 0)),
          ),
        ]);

        after(() => {
          vscode.debug.removeBreakpoints(vscode.debug.breakpoints);
        });

        vscode.debug.startDebugging(undefined, {
          type: DebugType.Node,
          request: 'launch',
          name: 'test',
          program: script,
        });

        const session = await new Promise<vscode.DebugSession>(resolve =>
          vscode.debug.onDidStartDebugSession(s =>
            '__pendingTargetId' in s.configuration ? resolve(s) : undefined
          )
        );

        await pickTermination(session, /breakpoint/i);

        const breakpointPicker = await eventuallyOk(() => {
          expect(createQuickPick.callCount).to.equal(2);
          const picker: vscode.QuickPick<vscode.QuickPickItem> =
            createQuickPick.getCall(1).returnValue;
          expect(picker.items.length).to.be.greaterThan(0, 'expected to have picker items');
          return picker;
        }, 5000);

        expect(breakpointPicker.items).to.containSubset([
          {
            description: 'for (let i = 0; i < 10; i++) {',
            label: 'testWorkspace/simpleNode/profilePlayground.js:6:16',
          },
          {
            description: 'setInterval(() => {',
            label: 'testWorkspace/simpleNode/profilePlayground.js:20:1',
          },
        ]);

        breakpointPicker.dispose();
      });

      it('sets substate correctly', async () => {
        const disposable = new DisposableList();
        disposable.push(
          vscode.commands.registerCommand('js-debug.test.callback', () => undefined),
        );

        vscode.debug.startDebugging(undefined, {
          type: DebugType.Node,
          request: 'launch',
          name: 'test',
          program: script,
        });

        const session = await new Promise<vscode.DebugSession>(resolve =>
          vscode.debug.onDidStartDebugSession(s =>
            '__pendingTargetId' in s.configuration ? resolve(s) : undefined
          )
        );

        await runCommand(vscode.commands, Commands.StartProfile, {
          sessionId: session.id,
          type: 'cpu',
          termination: { type: 'manual' },
        });

        await eventuallyOk(() => expect(session.name).to.contain('Profiling'), 2000);
        await runCommand(vscode.commands, Commands.StopProfile, session.id);
        await eventuallyOk(() => expect(session.name).to.not.contain('Profiling'), 2000);
        disposable.dispose();
      });

      it('works with pure command API', async () => {
        const callback = stub();
        const disposable = new DisposableList();
        disposable.push(vscode.commands.registerCommand('js-debug.test.callback', callback));

        vscode.debug.startDebugging(undefined, {
          type: DebugType.Node,
          request: 'launch',
          name: 'test',
          program: script,
        });

        const session = await new Promise<vscode.DebugSession>(resolve =>
          vscode.debug.onDidStartDebugSession(s =>
            '__pendingTargetId' in s.configuration ? resolve(s) : undefined
          )
        );

        await runCommand(vscode.commands, Commands.StartProfile, {
          sessionId: session.id,
          type: 'heap',
          termination: { type: 'manual' },
          onCompleteCommand: 'js-debug.test.callback',
        });

        await delay(1000);

        await runCommand(vscode.commands, Commands.StopProfile, session.id);

        const args = await eventuallyOk(() => {
          expect(callback.called).to.be.true;
          return callback.getCall(0).args[0];
        }, 2000);

        expect(() => JSON.parse(args.contents)).to.not.throw;
        expect(args.basename).to.match(/\.heapprofile$/);
        disposable.dispose();
      });

      it('profiles from launch', async function() {
        this.timeout(20 * 1000); // 20 seconds timeout
        vscode.debug.startDebugging(undefined, {
          type: DebugType.Node,
          request: 'launch',
          name: 'test',
          program: script,
          profileStartup: true,
        });

        const session = await new Promise<vscode.DebugSession>(resolve =>
          vscode.debug.onDidStartDebugSession(s =>
            '__pendingTargetId' in s.configuration ? resolve(s) : undefined
          )
        );

        await eventuallyOk(() => expect(session.name).to.contain('Profiling'), 2000);
        await runCommand(vscode.commands, Commands.StopProfile, session.id);
        await eventuallyOk(() => expect(session.name).to.not.contain('Profiling'), 2000);
      });
    });
  });

  describe('trace-profiling', () => {
    const busyWork = 'const end = Date.now() + 300; while (Date.now() < end) {}';

    const readTrace = async (file: string) => {
      const trace = JSON.parse(gunzipSync(await fs.readFile(file)).toString('utf-8'));
      expect(trace.metadata).to.containSubset({ source: 'DevTools' });
      expect(new Date(trace.metadata.startTime).getTime()).to.not.be.NaN;
      expect(trace.traceEvents).to.be.an('array').that.is.not.empty;
      return trace.traceEvents as { name: string; cat: string }[];
    };

    itIntegrates('is not offered for Node.js', async ({ r }) => {
      await r.initialize;

      const handle = await r.runScript(script);
      await handle.load();
      const { types } = await handle.dap.getSupportedProfilers({});
      expect(types).to.include.members(['cpu', 'heap', 'memory']);
      expect(types).to.not.include('trace');
    });

    itIntegrates('reports an error when a trace is requested for Node.js', async ({ r }) => {
      await r.initialize;

      const handle = await r.runScript(script);
      await handle.load();
      // the test DAP API resolves failed requests with their error message
      const result: unknown = await handle.dap.startProfile({ type: 'trace' });
      expect(result).to.be.a('string').that.contains('does not support');

      // the failed attempt does not leave a profile running
      const startedEvent = handle.dap.once('profileStarted');
      await handle.dap.startProfile({ type: 'cpu' });
      await handle.dap.stopProfile({});
      await assertValidOutputFile((await startedEvent).file);
    });

    itIntegrates('records a trace', async ({ r }) => {
      const p = await r.launchUrlAndLoad('index.html');
      expect((await p.dap.getSupportedProfilers({})).types).to.include('trace');

      const startedEvent = p.dap.once('profileStarted');
      await p.dap.startProfile({ type: 'trace' });
      await p.cdp.Runtime.evaluate({ expression: busyWork });
      await p.dap.stopProfile({});

      const events = await readTrace((await startedEvent).file);
      const names = new Set(events.map(e => e.name));
      expect(names).to.include('TracingStartedInBrowser');
      expect(names).to.include('Profile');
      expect(names).to.include('ProfileChunk');
    });

    itIntegrates('stops when a breakpoint is hit', async ({ r }) => {
      const p = await r.launchUrlAndLoad('index.html');
      const startedEvent = p.dap.once('profileStarted');
      await p.dap.startProfile({ type: 'trace', stopAtBreakpoint: [-1] });

      const profileFinished = p.dap.once('profilerStateUpdate', evt => !evt.running);
      p.cdp.Runtime.evaluate({ expression: `${busyWork}; debugger;` });
      const stopped = await p.dap.once('stopped');
      await profileFinished;

      const events = await readTrace((await startedEvent).file);
      expect(events.some(e => e.name === 'TracingStartedInBrowser')).to.be.true;
      await p.dap.continue({ threadId: stopped.threadId! });
    });

    itIntegrates('reports when the browser is already tracing', async ({ r }) => {
      const p = await r.launchUrlAndLoad('index.html');
      await p.cdp.Tracing.start({ transferMode: 'ReturnAsStream' });

      // the test DAP API resolves failed requests with their error message
      const result: unknown = await p.dap.startProfile({ type: 'trace' });
      expect(result).to.be.a('string').that.contains('already recording a performance trace');

      // the failed attempt does not leave a profile running
      await p.cdp.Tracing.end({});
      const startedEvent = p.dap.once('profileStarted');
      await p.dap.startProfile({ type: 'cpu' });
      await p.dap.stopProfile({});
      await assertValidOutputFile((await startedEvent).file);
    });

    describe('ui', () => {
      afterEach(async () => {
        await vscode.debug.stopDebugging();
      });

      const startSession = async (config: { type: string; [key: string]: unknown }) => {
        vscode.debug.startDebugging(undefined, { request: 'launch', name: 'test', ...config });
        return await new Promise<vscode.DebugSession>(resolve =>
          vscode.debug.onDidStartDebugSession(s =>
            '__pendingTargetId' in s.configuration ? resolve(s) : undefined
          )
        );
      };

      const startChrome = () =>
        startSession({
          type: DebugType.Chrome,
          url: 'about:blank',
          runtimeExecutable: require('playwright-core/lib/server').registry
            .findExecutable('chromium-headless-shell')
            .executablePathOrDie(),
          cleanUp: 'wholeBrowser',
        });

      const getOfferedTypes = async (session: vscode.DebugSession) => {
        vscode.commands.executeCommand(Commands.StartProfile, session.id);
        const picker = await eventuallyOk(() => {
          expect(createQuickPick.callCount).to.equal(1);
          const picker: vscode.QuickPick<vscode.QuickPickItem> = createQuickPick.getCall(0)
            .returnValue;
          expect(picker.items).to.not.be.empty;
          return picker;
        }, 10_000);

        const labels = picker.items.map(i => i.label);
        picker.hide();
        return labels;
      };

      it('defaults to a trace for browsers', async () => {
        const labels = await getOfferedTypes(await startChrome());
        expect(labels[0]).to.equal('Performance Trace');
        expect(labels).to.include('CPU Profile');
      });

      it('does not offer a trace for Node.js', async () => {
        const labels = await getOfferedTypes(
          await startSession({ type: DebugType.Node, program: script }),
        );
        expect(labels[0]).to.equal('CPU Profile');
        expect(labels).to.not.include('Performance Trace');
      });

      it('shows an error when a trace is requested for Node.js', async () => {
        const showErrorMessage = stub(vscode.window, 'showErrorMessage');
        try {
          const session = await startSession({ type: DebugType.Node, program: script });
          await runCommand(vscode.commands, Commands.StartProfile, {
            sessionId: session.id,
            type: 'trace',
            termination: { type: 'manual' },
          });

          await eventuallyOk(() => {
            expect(showErrorMessage.called).to.be.true;
            expect(showErrorMessage.getCall(0).args[0]).to.contain('does not support');
          }, 5000);
          await eventuallyOk(() => expect(session.name).to.not.contain('Profiling'), 2000);
        } finally {
          showErrorMessage.restore();
        }
      });

      it('works with pure command API', async () => {
        const callback = stub();
        const disposable = new DisposableList();
        disposable.push(vscode.commands.registerCommand('js-debug.test.callback', callback));

        const session = await startChrome();
        await runCommand(vscode.commands, Commands.StartProfile, {
          sessionId: session.id,
          type: 'trace',
          termination: { type: 'manual' },
          onCompleteCommand: 'js-debug.test.callback',
        });

        await delay(500);
        await runCommand(vscode.commands, Commands.StopProfile, session.id);

        const args = await eventuallyOk(() => {
          expect(callback.called).to.be.true;
          return callback.getCall(0).args[0];
        }, 5000);

        expect(JSON.parse(args.contents).traceEvents).to.be.an('array').that.is.not.empty;
        expect(args.basename).to.match(/\.json$/);
        disposable.dispose();
      });

      /**
       * Records a trace in the UI with the given visualizer extensions
       * "installed", and returns the arguments the trace was opened with.
       */
      const recordAndOpen = async (installed: { [extensionId: string]: string }) => {
        const getExtension = vscode.extensions.getExtension;
        const extensionsStub = stub(vscode.extensions, 'getExtension').callsFake(id =>
          installed[id]
            ? ({
              packageJSON: { contributes: { customEditors: [{ viewType: installed[id] }] } },
            } as vscode.Extension<unknown>)
            : getExtension(id)
        );
        // custom editors from the stubbed extensions don't exist, so don't really open them
        const executeCommand = vscode.commands.executeCommand;
        const commandStub = stub(vscode.commands, 'executeCommand').callsFake(
          (command: string, ...args: unknown[]) =>
            command === 'vscode.openWith' || command === 'vscode.open'
              ? Promise.resolve()
              : executeCommand(command, ...args),
        );

        let file: string | undefined;
        try {
          const session = await startChrome();
          await runCommand(vscode.commands, Commands.StartProfile, {
            sessionId: session.id,
            type: 'trace',
            termination: { type: 'manual' },
          });

          await delay(500);
          await runCommand(vscode.commands, Commands.StopProfile, session.id);

          const args = await eventuallyOk(() => {
            const call = commandStub
              .getCalls()
              .find(c => c.args[0] === 'vscode.openWith' || c.args[0] === 'vscode.open');
            expect(call).to.not.be.undefined;
            return call!.args as [string, vscode.Uri, string?];
          }, 5000);

          file = args[1].fsPath;
          expect(basename(file)).to.match(/^Trace-\d{8}T\d{6}\.json\.gz$/);
          await readTrace(file);
          return args;
        } finally {
          extensionsStub.restore();
          commandStub.restore();
          if (file) {
            await fs.unlink(file).catch(() => undefined);
          }
        }
      };

      it('opens the trace in the timeline when installed', async () => {
        const [command, , viewType] = await recordAndOpen({
          'ms-vscode.vscode-js-profile-flame': 'jsProfileVisualizer.trace.flame',
          'ms-vscode.vscode-js-profile-table': 'jsProfileVisualizer.trace.table',
        });
        expect(command).to.equal('vscode.openWith');
        expect(viewType).to.equal('jsProfileVisualizer.trace.flame');
      });

      it('opens the trace in the table otherwise', async () => {
        const [command, , viewType] = await recordAndOpen({
          'ms-vscode.vscode-js-profile-table': 'jsProfileVisualizer.trace.table',
        });
        expect(command).to.equal('vscode.openWith');
        expect(viewType).to.equal('jsProfileVisualizer.trace.table');
      });

      it('opens the trace in the default editor without the visualizer', async () => {
        const [command] = await recordAndOpen({
          'ms-vscode.vscode-js-profile-table': 'jsProfileVisualizer.cpuprofile.table',
        });
        expect(command).to.equal('vscode.open');
      });
    });
  });
});
