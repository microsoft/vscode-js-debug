/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { stub } from 'sinon';
import * as vscode from 'vscode';
import { upcastPartial } from '../../common/objUtils';
import { getDeferred } from '../../common/promiseUtil';
import { DelegateLauncherFactory } from '../../targets/delegate/delegateLauncherFactory';
import { ITerminalLauncherLike } from '../../targets/node/terminalNodeLauncher';
import { ITarget } from '../../targets/targets';
import { launchVirtualTerminalParent } from '../../ui/debugTerminalUI';

describe('terminal auto attach', () => {
  it('delegates each target once when working directory lookups overlap', async () => {
    const makeTarget = () =>
      upcastPartial<ITarget>({ parent: () => undefined, targetInfo: upcastPartial({}) });
    const first = makeTarget();
    const second = makeTarget();
    let targets = [first];
    const lookupStarted = getDeferred<void>();
    const telemetry = getDeferred<undefined>();
    const changed = stub();
    const launcher = upcastPartial<ITerminalLauncherLike>({
      launch: stub().resolves(),
      onTargetListChanged: changed,
      targetList: () => targets,
      getProcessTelemetry: () => {
        if (lookupStarted.hasSettled()) {
          return Promise.resolve(undefined);
        }
        lookupStarted.resolve();
        return telemetry.promise;
      },
    });
    const delegates = new DelegateLauncherFactory();
    const add = stub(delegates, 'addDelegate').callThrough();
    const remove = stub(delegates, 'removeDelegate').callThrough();
    const start = stub(vscode.debug, 'startDebugging').resolves(true);
    try {
      await launchVirtualTerminalParent(delegates, launcher);
      const notify: () => Promise<void> = changed.firstCall.firstArg;
      const firstChange = notify();
      await lookupStarted.promise;
      targets = [first, second];
      await notify();
      targets = [second];
      await notify();
      telemetry.resolve(undefined);
      await firstChange;

      targets = [];
      await notify();
      expect(add.args.map(([target]) => target)).to.deep.equal([first, second]);
      expect(remove.args.map(([target]) => target)).to.deep.equal([first, second]);
      expect(start.args.map(([, config]) => (config as vscode.DebugConfiguration).delegateId))
        .to.deep.equal([add.secondCall.returnValue]);
    } finally {
      start.restore();
    }
  });
});
