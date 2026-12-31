/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import * as fs from 'fs';
import { promises as fsPromises } from 'fs';
import { inject, injectable } from 'inversify';
import * as os from 'os';
import * as path from 'path';
import { IFsUtils, LocalFsUtils } from '../../common/fsUtils';
import { some } from '../../common/promiseUtil';
import { nvmHomeNotFound, nvmNotFound, nvmVersionNotFound, nvsNotFound } from '../../dap/errors';
import { ProtocolError } from '../../dap/protocolError';

/**
 * Resolves the location of Node installation querying an nvm installation.
 */
export interface INvmResolver {
  /**
   * Returns a PATH segment to add by loading the given nvm version.
   * Throws a ProtocolError if the requested version is not found in the path.
   */
  resolveNvmVersionPath(version: string): Promise<{ directory: string; binary: string }>;
}

export const INvmResolver = Symbol('INvmResolver');

interface IVersionStringData {
  nvsFormat: boolean;
  remoteName: string;
  semanticVersion: string;
  arch: string;
}

const enum Vars {
  NvsHome = 'NVS_HOME',
  WindowsNvmHome = 'NVM_HOME',
  UnixNvmHome = 'NVM_DIR',
  FnmHome = 'FNM_DIR',
  NodenvRoot = 'NODENV_ROOT',
}

@injectable()
export class NvmResolver implements INvmResolver {
  constructor(
    @inject(IFsUtils) private readonly fsUtils = new LocalFsUtils(fsPromises),
    private readonly env = process.env,
    private readonly arch = process.arch,
    private readonly platform = process.platform,
    private readonly homedir = os.homedir(),
  ) {}

  public async resolveNvmVersionPath(version: string) {
    let directory: string | undefined = undefined;
    const versionManagers: string[] = [];
    const versionData = this.parseVersionString(version);

    let nvsHome = this.env[Vars.NvsHome];
    if (!nvsHome) {
      // NVS_HOME is not always set. Probe for 'nvs' directory instead
      const nvsDir = this.platform === 'win32'
        ? path.join(this.env['LOCALAPPDATA'] || '', 'nvs')
        : path.join(this.env['HOME'] || '', '.nvs');
      if (fs.existsSync(nvsDir)) {
        nvsHome = nvsDir;
      }
    }

    if (versionData.nvsFormat || nvsHome) {
      directory = await this.resolveNvs(nvsHome, versionData);
      if (!directory && versionData.nvsFormat) {
        throw new ProtocolError(nvmVersionNotFound(version, 'nvs'));
      }
      versionManagers.push('nvs');
    }

    if (!directory) {
      if (this.platform === 'win32') {
        if (this.env[Vars.WindowsNvmHome]) {
          directory = await this.resolveWindowsNvm(version);
          versionManagers.push('nvm-windows');
        }
      } else {
        const nvmDir = this.env[Vars.UnixNvmHome] || path.join(this.homedir, '.nvm');
        if (await this.fsUtils.exists(nvmDir)) {
          directory = await this.resolveUnixNvm(version);
          versionManagers.push('nvm');
        }
      }
    }

    if (!directory) {
      const fnmDir = this.platform === 'win32'
        ? this.env[Vars.FnmHome] || path.join(this.env['APPDATA'] || '', 'fnm')
        : this.env[Vars.FnmHome] || path.join(this.homedir, '.fnm');
      if (await this.fsUtils.exists(fnmDir)) {
        directory = await this.resolveFnm(version, fnmDir);
        versionManagers.push('fnm');
      }
    }

    if (!directory && this.platform !== 'win32') {
      const nodenvDir = this.env[Vars.NodenvRoot] || path.join(this.homedir, '.nodenv');
      if (await this.fsUtils.exists(nodenvDir)) {
        directory = await this.resolveNodenv(version, nodenvDir);
        versionManagers.push('nodenv');
      }
    }

    if (!versionManagers.length) {
      throw new ProtocolError(nvmNotFound());
    }

    if (!directory || !(await this.fsUtils.exists(directory))) {
      throw new ProtocolError(nvmVersionNotFound(version, versionManagers.join('/')));
    }

    return { directory, binary: await this.getBinaryInFolder(directory) };
  }

  /**
   * Returns the Node binary in the given folder. In recent versions of x64
   * nvm on windows, nvm installs the exe as "node64" rather than "node".
   * This detects that.
   */
  private async getBinaryInFolder(dir: string) {
    if (
      await some(['node64.exe', 'node64'].map(exe => this.fsUtils.exists(path.join(dir, exe))))
    ) {
      return 'node64';
    }

    return 'node';
  }

  private async resolveNvs(
    nvsHome: string | undefined,
    { remoteName, semanticVersion, arch }: IVersionStringData,
  ) {
    if (!nvsHome) {
      throw new ProtocolError(nvsNotFound());
    }

    const dir = this.findBinFolderForVersion(
      path.join(nvsHome, remoteName),
      semanticVersion,
      d => fs.existsSync(path.join(d, arch)),
    );

    if (!dir) {
      return undefined;
    }

    return this.platform !== 'win32' ? path.join(dir, arch, 'bin') : path.join(dir, arch);
  }

  private async resolveUnixNvm(version: string) {
    // macOS and linux
    let nvmHome = this.env[Vars.UnixNvmHome];
    if (!nvmHome) {
      // if NVM_DIR is not set. Probe for '.nvm' directory instead
      const nvmDir = path.join(this.env['HOME'] || '', '.nvm');
      if (await this.fsUtils.exists(nvmDir)) {
        nvmHome = nvmDir;
      }
    }
    if (!nvmHome) {
      throw new ProtocolError(nvmNotFound());
    }
    const directory = this.findBinFolderForVersion(
      path.join(nvmHome, 'versions', 'node'),
      `v${version}`,
    );

    return directory ? path.join(directory, 'bin') : undefined;
  }

  private async resolveWindowsNvm(version: string) {
    const nvmHome = this.env[Vars.WindowsNvmHome];
    if (!nvmHome) {
      throw new ProtocolError(nvmHomeNotFound());
    }

    return this.findBinFolderForVersion(nvmHome, `v${version}`);
  }

  private async resolveFnm(version: string, fnmHome: string) {
    const directory = this.findBinFolderForVersion(
      path.join(fnmHome, 'node-versions'),
      `v${version}`,
    );

    if (!directory) return;

    return this.platform === 'win32'
      ? path.join(directory, 'installation')
      : path.join(directory, 'installation', 'bin');
  }

  private async resolveNodenv(version: string, nodenvRoot: string) {
    const versionsDir = path.join(nodenvRoot, 'versions');
    const directory = this.findBinFolderForVersion(versionsDir, version)
      || this.findBinFolderForVersion(versionsDir, `v${version}`);

    return directory ? path.join(directory, 'bin') : undefined;
  }

  private findBinFolderForVersion(
    dir: string,
    version: string,
    extraTest?: (candidateDir: string) => void,
  ): string | undefined {
    if (!fs.existsSync(dir)) {
      return undefined;
    }

    const available = fs.readdirSync(dir);
    if (available.includes(version)) {
      return path.join(dir, version);
    }

    const best = available
      .filter(p => p.startsWith(`${version}.`))
      .sort(semverSortAscending)
      .filter(p => (extraTest ? extraTest(path.join(dir, p)) : true))
      .pop();

    return best ? path.join(dir, best) : undefined;
  }

  /**
   * Parses a node version string into remote name, semantic version, and architecture
   * components. Infers some unspecified components based on configuration.
   */
  private parseVersionString(versionString: string): IVersionStringData {
    // Pattern: (flavor?)/(v?)X.X.X/(arch?)
    const versionRegex =
      /^(([\w-]+)\/)?(v?(\d+(\.\d+(\.\d+)?)?))(\/((x86)|(32)|((x)?64)|(arm\w*)|(ppc\w*)))?$/i;

    const match = versionRegex.exec(versionString);
    if (!match) {
      throw new Error('Invalid version string: ' + versionString);
    }

    const nvsFormat = !!(match[2] || match[8]);
    const remoteName = match[2] || 'node';
    const semanticVersion = match[4] || '';
    const arch = nvsStandardArchName(match[8] || this.arch);

    return { nvsFormat, remoteName, semanticVersion, arch };
  }
}

const semverSortAscending = (a: string, b: string) => {
  const matchA = /([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(a);
  const matchB = /([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(b);
  if (!matchA || !matchB) {
    return (matchB ? -1 : 0) + (matchA ? 1 : 0);
  }

  const [, aMajor, aMinor, aPatch] = matchA;
  const [, bMajor, bMinor, bPatch] = matchB;
  return (
    Number(aMajor) - Number(bMajor)
    || Number(aMinor) - Number(bMinor)
    || Number(aPatch) - Number(bPatch)
  );
};

function nvsStandardArchName(arch: string) {
  switch (arch) {
    case '32':
    case 'x86':
    case 'ia32':
      return 'x86';
    case '64':
    case 'x64':
    case 'amd64':
      return 'x64';
    case 'arm':
      // eslint-disable-next-line
      const armVersion = (process.config.variables as any).arm_version;
      return armVersion ? 'armv' + armVersion + 'l' : 'arm';
    default:
      return arch;
  }
}
