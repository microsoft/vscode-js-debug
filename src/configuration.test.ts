/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { DebugType } from './common/contributionUtils';
import { applyDefaults, ITerminalLaunchConfiguration } from './configuration';

describe('configuration', () => {
  it('ignores a ${workspaceFolder} envFile when no folder is open', () => {
    const config = applyDefaults({
      type: DebugType.Terminal,
      request: 'launch',
      name: 'test',
      envFile: '${workspaceFolder}/.env',
    }) as ITerminalLaunchConfiguration;

    expect(config.envFile).to.equal(null);
  });
});
