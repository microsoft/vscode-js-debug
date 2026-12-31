/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import * as path from 'path';
import { SinonFakeTimers, useFakeTimers } from 'sinon';
import { isRelevantExtensionChange, ReloadScheduler } from './extensionAutoReload';
import { extensionProfileDirName, isExtensionProfileDirName } from './extensionId';

describe('ReloadScheduler', () => {
  let clock: SinonFakeTimers;
  let reloads: number[];
  let reloadDuration: number;
  let running: number;
  let maxRunning: number;
  let scheduler: ReloadScheduler;

  beforeEach(() => {
    clock = useFakeTimers();
    reloads = [];
    reloadDuration = 0;
    running = 0;
    maxRunning = 0;
    scheduler = new ReloadScheduler(
      async () => {
        reloads.push(Date.now());
        maxRunning = Math.max(maxRunning, ++running);
        if (reloadDuration) {
          await new Promise(r => setTimeout(r, reloadDuration));
        }
        running--;
      },
      () => undefined,
      1500,
      2000,
    );
  });

  afterEach(() => {
    scheduler.dispose();
    clock.restore();
  });

  const changeAt = async (ms: number) => {
    await clock.tickAsync(ms - Date.now());
    scheduler.schedule();
  };

  it('reloads once a burst of changes goes quiet', async () => {
    await changeAt(0);
    await changeAt(300);
    await changeAt(900);
    await clock.tickAsync(5000);
    expect(reloads).to.deep.equal([2400]);
  });

  it('does not reload again while the last reload is cooling down', async () => {
    // a watch build writing in three bursts, as seen in a real session: a
    // 400ms debounce turned this into three reloads, the last landing while
    // the previous reload's worker was still starting up
    await changeAt(0);
    await changeAt(2400);
    await changeAt(3380);
    await clock.tickAsync(10000);
    expect(reloads).to.deep.equal([1500, 4880]);
    expect(reloads[1] - reloads[0]).to.be.at.least(2000);
  });

  it('waits out the cooldown even after a short quiet period', async () => {
    await changeAt(0);
    await changeAt(1600);
    await clock.tickAsync(10000);
    expect(reloads).to.deep.equal([1500, 3500]);
  });

  it('folds changes during a reload into one reload afterwards, never overlapping', async () => {
    reloadDuration = 1000;
    await changeAt(0);
    await changeAt(1700);
    await changeAt(2000);
    await clock.tickAsync(10000);
    expect(reloads).to.deep.equal([1500, 4500]);
    expect(maxRunning).to.equal(1);
  });

  it('stops after being disposed', async () => {
    await changeAt(0);
    scheduler.dispose();
    await clock.tickAsync(5000);
    expect(reloads).to.be.empty;
  });
});

describe('extension auto-reload', () => {
  const ext = path.resolve('/project/dist');

  it('reloads for changes to extension files', () => {
    expect(isRelevantExtensionChange(ext, 'background.js', [])).to.be.true;
    expect(isRelevantExtensionChange(ext, path.join('views', 'popup.html'), [])).to.be.true;
  });

  it('ignores dependency and hidden folders', () => {
    expect(isRelevantExtensionChange(ext, path.join('node_modules', 'x', 'a.js'), [])).to.be
      .false;
    expect(isRelevantExtensionChange(ext, path.join('.cache', 'a.js'), [])).to.be.false;
  });

  it('ignores a profile inside the extension folder, which would loop', () => {
    const profile = path.join(ext, 'profile');
    expect(isRelevantExtensionChange(ext, path.join('profile', 'Default', 'x'), [profile])).to.be
      .false;
    expect(isRelevantExtensionChange(ext, 'background.js', [profile])).to.be.true;
  });
});

describe('extension profile directories', () => {
  it('recognizes only directories the debugger creates', () => {
    expect(isExtensionProfileDirName(extensionProfileDirName('/a/dist', 'a'.repeat(32)))).to.be
      .true;
    expect(isExtensionProfileDirName('Default')).to.be.false;
    expect(isExtensionProfileDirName('.profile')).to.be.false;
    expect(isExtensionProfileDirName('js-debug-ext-zzzzzzzz-12345678')).to.be.false;
  });
});
