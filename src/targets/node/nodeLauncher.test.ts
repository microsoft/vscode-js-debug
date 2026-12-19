/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { shouldResolveCompiledEntrypoint } from './nodeLauncher';

describe('NodeLauncher shouldResolveCompiledEntrypoint', () => {
  it('resolves compiled entrypoints for default node launches', () => {
    expect(shouldResolveCompiledEntrypoint({ runtimeExecutable: 'node', runtimeArgs: [] })).to.be
      .true;
    expect(
      shouldResolveCompiledEntrypoint({
        runtimeExecutable: process.platform === 'win32'
          ? 'C:\\Program Files\\nodejs\\node.exe'
          : '/usr/local/bin/node',
        runtimeArgs: ['--nolazy'],
      }),
    ).to.be.true;
    expect(shouldResolveCompiledEntrypoint({ runtimeExecutable: null, runtimeArgs: [] })).to.be
      .true;
  });

  it('skips resolving compiled entrypoints for non-node runtimes', () => {
    expect(shouldResolveCompiledEntrypoint({ runtimeExecutable: 'tsx', runtimeArgs: [] })).to.be
      .false;
    expect(
      shouldResolveCompiledEntrypoint({
        runtimeExecutable: '/usr/local/bin/ts-node',
        runtimeArgs: [],
      }),
    ).to.be.false;
    expect(shouldResolveCompiledEntrypoint({ runtimeExecutable: 'bun', runtimeArgs: [] })).to.be
      .false;
    expect(shouldResolveCompiledEntrypoint({ runtimeExecutable: 'deno', runtimeArgs: [] })).to.be
      .false;
  });

  it('skips resolving compiled entrypoints when Node TS flags or loaders are passed', () => {
    expect(
      shouldResolveCompiledEntrypoint({
        runtimeExecutable: 'node',
        runtimeArgs: ['--experimental-strip-types'],
      }),
    ).to.be.false;
    expect(
      shouldResolveCompiledEntrypoint({
        runtimeExecutable: 'node',
        runtimeArgs: ['--import=tsx'],
      }),
    ).to.be.false;
    expect(
      shouldResolveCompiledEntrypoint({
        runtimeExecutable: 'node',
        runtimeArgs: ['-r', 'ts-node/register'],
      }),
    ).to.be.false;
    expect(
      shouldResolveCompiledEntrypoint({
        runtimeExecutable: 'node',
        runtimeArgs: ['--loader', 'ts-node/esm'],
      }),
    ).to.be.false;
  });
});
