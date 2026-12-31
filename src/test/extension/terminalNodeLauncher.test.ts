/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fs } from 'fs';
import { SinonStub, stub } from 'sinon';
import * as vscode from 'vscode';
import { IPortLeaseTracker } from '../../adapter/portLeaseTracker';
import { Logger } from '../../common/logging/logger';
import { upcastPartial } from '../../common/objUtils';
import {
  chromeLaunchConfigDefaults,
  edgeLaunchConfigDefaults,
  terminalBaseDefaults,
} from '../../configuration';
import { INodeBinaryProvider, NodeBinary } from '../../targets/node/nodeBinaryProvider';
import { TerminalNodeLauncher } from '../../targets/node/terminalNodeLauncher';
import { ISourcePathResolverFactory } from '../../targets/sourcePathResolverFactory';
import { ILaunchContext } from '../../targets/targets';

describe('TerminalNodeLauncher', () => {
  const server = { ...terminalBaseDefaults, command: 'npm start' };
  const executeCommand = stub();
  let createTerminal: SinonStub;
  let launcher: TerminalNodeLauncher;

  beforeEach(() => {
    executeCommand.reset();
    createTerminal = stub(vscode.window, 'createTerminal').returns(
      upcastPartial<vscode.Terminal>({
        show: () => undefined,
        shellIntegration: upcastPartial<vscode.TerminalShellIntegration>({ executeCommand }),
      }),
    );
    launcher = new TerminalNodeLauncher(
      upcastPartial<INodeBinaryProvider>({
        resolveAndValidate: () => Promise.resolve(new NodeBinary('node', undefined)),
      }),
      Logger.null,
      fs,
      upcastPartial<ISourcePathResolverFactory>({ create: stub() }),
      upcastPartial<IPortLeaseTracker>({ isMandated: false }),
      new Set(),
      undefined,
    );
  });

  afterEach(() => {
    launcher.dispose();
    createTerminal.restore();
  });

  for (const defaults of [chromeLaunchConfigDefaults, edgeLaunchConfigDefaults]) {
    it(`runs the server command of a ${defaults.type} configuration`, async () => {
      const result = await launcher.launch(
        { ...defaults, server },
        upcastPartial<ILaunchContext>({}),
      );

      expect(result.blockSessionTermination).to.be.true;
      expect(executeCommand.args).to.deep.equal([['npm start']]);
    });

    it(`ignores a ${defaults.type} configuration without a server`, async () => {
      const result = await launcher.launch(defaults, upcastPartial<ILaunchContext>({}));

      expect(result.blockSessionTermination).to.be.false;
      expect(createTerminal.called).to.be.false;
    });
  }
});
