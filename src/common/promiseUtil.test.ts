/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { delay, limitConcurrency } from './promiseUtil';

describe('promiseUtil', () => {
  it('limitConcurrency', async () => {
    let running = 0;
    let maxRunning = 0;
    const fn = limitConcurrency(3, async (i: number) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await delay(i % 2);
      running--;
      if (i === 5) {
        throw new Error('oh no');
      }
      return i;
    });

    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => fn(i)));
    expect(maxRunning).to.equal(3);
    expect(results.map(r => (r.status === 'fulfilled' ? r.value : 'err'))).to.deep.equal(
      Array.from({ length: 20 }, (_, i) => (i === 5 ? 'err' : i)),
    );
  });
});
