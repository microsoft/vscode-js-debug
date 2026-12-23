/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fsPromises } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LocalFsUtils } from '../../common/fsUtils';
import { ProtocolError } from '../../dap/protocolError';
import { NvmResolver } from './nvmResolver';

describe('NvmResolver', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'js-debug-nvm-resolver-'));
  });

  afterEach(async () => {
    await fsPromises.rm(tempDir, { recursive: true, force: true });
  });

  it('resolves exact and partial versions from NODENV_ROOT (#763)', async () => {
    const nodenvRoot = path.join(tempDir, 'nodenv');
    const v1817 = path.join(nodenvRoot, 'versions', '18.17.0', 'bin');
    const v1819 = path.join(nodenvRoot, 'versions', '18.19.1', 'bin');
    await fsPromises.mkdir(v1817, { recursive: true });
    await fsPromises.mkdir(v1819, { recursive: true });

    const resolver = new NvmResolver(
      new LocalFsUtils(fsPromises),
      { NODENV_ROOT: nodenvRoot },
      'x64',
      'linux',
      tempDir,
    );

    expect(await resolver.resolveNvmVersionPath('18.17.0')).to.deep.equal({
      directory: v1817,
      binary: 'node',
    });
    expect(await resolver.resolveNvmVersionPath('18')).to.deep.equal({
      directory: v1819,
      binary: 'node',
    });
  });

  it('falls back to ~/.nodenv when NODENV_ROOT is unset (#763)', async () => {
    const v20 = path.join(tempDir, '.nodenv', 'versions', '20.11.0', 'bin');
    await fsPromises.mkdir(v20, { recursive: true });

    const resolver = new NvmResolver(
      new LocalFsUtils(fsPromises),
      {},
      'x64',
      'darwin',
      tempDir,
    );

    expect(await resolver.resolveNvmVersionPath('20.11.0')).to.deep.equal({
      directory: v20,
      binary: 'node',
    });
  });

  it('throws nvmVersionNotFound mentioning nodenv when version is missing (#763)', async () => {
    const nodenvRoot = path.join(tempDir, 'nodenv');
    await fsPromises.mkdir(path.join(nodenvRoot, 'versions', '18.17.0', 'bin'), {
      recursive: true,
    });

    const resolver = new NvmResolver(
      new LocalFsUtils(fsPromises),
      { NODENV_ROOT: nodenvRoot },
      'x64',
      'linux',
      tempDir,
    );

    let err: unknown;
    try {
      await resolver.resolveNvmVersionPath('22.0.0');
    } catch (e) {
      err = e;
    }

    expect(err).to.be.an.instanceOf(ProtocolError);
    expect((err as ProtocolError).message).to.include('nodenv');
  });
});
