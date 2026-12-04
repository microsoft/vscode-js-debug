/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { SinonFakeTimers, useFakeTimers } from 'sinon';
import { RecentMemo } from './recentMemo';

describe('RecentMemo', () => {
  let clock: SinonFakeTimers;
  beforeEach(() => {
    clock = useFakeTimers();
  });
  afterEach(() => {
    clock.restore();
  });

  it('shares results until they are unused for a lifetime', async () => {
    const memo = new RecentMemo<number>(100);
    let calls = 0;
    const fn = async () => ++calls;

    expect(await memo.get('a', fn)).to.equal(1);
    expect(await memo.get('a', fn)).to.equal(1);
    expect(await memo.get('b', fn)).to.equal(2);

    clock.tick(150);
    expect(await memo.get('a', fn)).to.equal(1); // used, so kept alive
    clock.tick(250);
    expect(await memo.get('a', fn)).to.equal(3);
  });

  it('does not memoize rejections', async () => {
    const memo = new RecentMemo<number>(100);
    await memo.get('a', () => Promise.reject(new Error('oh no'))).catch(() => undefined);
    expect(await memo.get('a', async () => 1)).to.equal(1);
  });
});
