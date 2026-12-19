/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { spawnSync } from 'child_process';
import { IAutoAttachInfo } from './environment';

/** Exit code of the handoff process when nothing is listening on the pipe. */
const unavailableExitCode = 2;

type DeferredHandoffResult =
  | { status: 'ok' }
  | { status: 'unavailable' }
  | { status: 'error'; stderr: string };

/**
 * The bootloader must call inspector.open() synchronously, which will block
 * the event loop. Spawn the watchdog handoff in a new process to debug this.
 *
 * Minified code is given in spawnSync:
 *
 * const c: Socket = require('net').createConnection(process.env.NODE_INSPECTOR_IPC);
 * setTimeout(() => {
 *   console.error('timeout');
 *   process.exit(1);
 * }, 10000);
 * c.on('error', err => {
 *   // a stale socket (e.g. left by a closed VS Code window) or a removed pipe
 *   if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
 *     process.exit(2);
 *   }
 *   console.error(err);
 *   process.exit(1);
 * });
 * c.on('connect', () => {
 *   c.write(process.env.NODE_INSPECTOR_INFO, 'utf-8');
 *   c.write(Buffer.from([0]));
 *   c.on('data', c => {
 *     console.error('read byte', c[0]);
 *     process.exit(c[0]);
 *   });
 * });
 */
export function handoffToDeferredIpc(
  execPath: string,
  ipcAddress: string,
  info: IAutoAttachInfo,
): DeferredHandoffResult {
  const { status, stderr } = spawnSync(
    execPath,
    [
      '-e',
      `const c=require("net").createConnection(process.env.NODE_INSPECTOR_IPC);setTimeout(()=>{console.error("timeout"),process.exit(1)},10000),c.on("error",e=>{if(e.code==="ECONNREFUSED"||e.code==="ENOENT"){process.exit(2)}console.error(e),process.exit(1)}),c.on("connect",()=>{c.write(process.env.NODE_INSPECTOR_INFO,"utf-8"),c.write(Buffer.from([0])),c.on("data",e=>{console.error("read byte",e[0]),process.exit(e[0])})});`,
    ],
    {
      env: {
        NODE_SKIP_PLATFORM_CHECK: process.env.NODE_SKIP_PLATFORM_CHECK,
        NODE_INSPECTOR_INFO: JSON.stringify(info),
        NODE_INSPECTOR_IPC: ipcAddress,
        ELECTRON_RUN_AS_NODE: '1',
      },
    },
  );

  if (status === unavailableExitCode) {
    return { status: 'unavailable' };
  }

  if (status) {
    return { status: 'error', stderr: stderr?.toString() ?? '' };
  }

  return { status: 'ok' };
}
