/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { createSandbox, stub } from 'sinon';
import * as vscode from 'vscode';
import { Commands } from '../../common/contributionUtils';
import { EventEmitter } from '../../common/events';
import { upcastPartial } from '../../common/objUtils';
import { registerCustomBreakpointsUI } from '../../ui/customBreakpointsUI';
import { DebugSessionTracker } from '../../ui/debugSessionTracker';
import { TestMemento } from '../testMemento';

describe('browser breakpoints', () => {
  const sandbox = createSandbox();
  afterEach(() => sandbox.restore());

  for (const match of ['/api/orders', '']) {
    it(`restores an XHR breakpoint for ${match || 'any URL'} without event breakpoints`, () => {
      const added = new EventEmitter<vscode.DebugSession>();
      const sessions: vscode.DebugSession[] = [];
      const accept = new EventEmitter<void>();
      const input = upcastPartial<vscode.InputBox>({
        onDidAccept: accept.event,
        show: stub(),
        dispose: stub(),
      });
      sandbox.stub(vscode.window, 'createInputBox').returns(input);
      sandbox.stub(vscode.window, 'createTreeView').returns(
        upcastPartial<vscode.TreeView<unknown>>({ onDidChangeCheckboxState: stub() }),
      );
      const register = sandbox.stub(vscode.commands, 'registerCommand');
      registerCustomBreakpointsUI(
        upcastPartial<vscode.ExtensionContext>({
          workspaceState: new TestMemento(),
          subscriptions: [],
        }),
        upcastPartial<DebugSessionTracker>({
          onSessionAdded: added.event,
          onSessionEnded: stub(),
          getConcreteSessions: () => sessions,
        }),
      );

      register.withArgs(Commands.AddXHRBreakpoints).firstCall.args[1]();
      input.value = match;
      accept.fire();

      const startSession = (id: string) => {
        const customRequest = stub().resolves({ supported: false });
        const session = upcastPartial<vscode.DebugSession>({
          configuration: {
            type: 'pwa-chrome',
            name: 'test',
            request: 'launch',
            __pendingTargetId: id,
          },
          customRequest,
        });
        sessions.push(session);
        added.fire(session);
        return customRequest.withArgs('setCustomBreakpoints');
      };

      const requests = startSession('1');
      expect(requests.args).to.deep.equal([
        ['setCustomBreakpoints', { ids: [], xhr: [match] }],
      ]);

      register.withArgs(Commands.RemoveAllCustomBreakpoints).firstCall.args[1]();
      expect(requests.args).to.deep.equal([
        ['setCustomBreakpoints', { ids: [], xhr: [match] }],
        ['setCustomBreakpoints', { ids: [], xhr: [] }],
      ]);
      expect(startSession('2').called).to.be.false;
    });
  }
});
