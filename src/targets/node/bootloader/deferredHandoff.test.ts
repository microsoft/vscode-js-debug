/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import * as os from 'os';
import * as path from 'path';
import { IAutoAttachInfo } from './environment';
import { handoffToDeferredIpc } from './deferredHandoff';

const sampleInfo: IAutoAttachInfo = {
  ipcAddress: 'unused',
  pid: '1234',
  telemetry: {
    cwd: process.cwd(),
    processId: 1234,
    nodeVersion: process.version,
    architecture: process.arch,
  },
  scriptName: 'index.js',
  inspectorURL: 'ws://127.0.0.1:9229/test',
  waitForDebugger: true,
  ownId: 'own-id',
};

describe('handoffToDeferredIpc', () => {
  it('returns unavailable when the IPC pipe does not exist', () => {
    const missingPipe = process.platform === 'win32'
      ? `\\\\.\\pipe\\js-debug-missing-${process.pid}-${Date.now()}`
      : path.join(os.tmpdir(), `js-debug-missing-${process.pid}-${Date.now()}.sock`);

    const result = handoffToDeferredIpc(process.execPath, missingPipe, sampleInfo);
    expect(result).to.deep.equal({ status: 'unavailable' });
  });
});
