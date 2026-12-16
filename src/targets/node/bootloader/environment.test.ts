/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { mergeAutoAttachNodeOptions, stripBootloaderFromNodeOptions } from './environment';

describe('BootloaderEnvironment NODE_OPTIONS helpers', () => {
  it('strips unquoted, quoted, and Windows bootloader --require flags', () => {
    expect(
      stripBootloaderFromNodeOptions(' --require /tmp/storage/bootloader.js '),
    ).to.equal('');

    expect(
      stripBootloaderFromNodeOptions(
        ' --require "/Users/me/Application Support/bootloader.js" --max-old-space-size=4096 ',
      ),
    ).to.equal('--max-old-space-size=4096');

    expect(
      stripBootloaderFromNodeOptions(
        '--require=C:\\ext\\bootloader.js -r /other/bootloader.js --require ./app/register.js',
      ),
    ).to.equal('--require ./app/register.js');
  });

  it('prepends when no inherited bootloader exists and replaces stale bootloaders', () => {
    expect(mergeAutoAttachNodeOptions(' --require /new/bootloader.js ', undefined)).to.deep.equal({
      replace: false,
      value: ' --require /new/bootloader.js ',
    });

    expect(
      mergeAutoAttachNodeOptions(
        ' --require /new/bootloader.js ',
        '--max-old-space-size=4096',
      ),
    ).to.deep.equal({
      replace: false,
      value: ' --require /new/bootloader.js ',
    });

    expect(
      mergeAutoAttachNodeOptions(
        ' --require /new/bootloader.js ',
        ' --require "/old/storage/bootloader.js" --max-old-space-size=4096',
      ),
    ).to.deep.equal({
      replace: true,
      value: ' --require /new/bootloader.js --max-old-space-size=4096',
    });

    expect(
      mergeAutoAttachNodeOptions(
        ' --require /new/bootloader.js ',
        ' --require /old/bootloader.js ',
      ),
    ).to.deep.equal({
      replace: true,
      value: ' --require /new/bootloader.js ',
    });
  });
});
