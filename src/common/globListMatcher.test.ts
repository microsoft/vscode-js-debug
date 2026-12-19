/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import micromatch from 'micromatch';
import { GlobListMatcher } from './globListMatcher';

describe('GlobListMatcher', () => {
  const patterns = [
    '**',
    '!**/node_modules/**',
    '/proj/**',
    '/proj/out/**/*.*',
    '!/proj/out/vendor/**',
    'c:/Users/[a]/**',
    '!(foo)/**',
    '**/*.map',
    '/proj/node_modules/keep/**',
  ];
  const items = [
    '/proj/out/a.js',
    '/proj/out/vendor/b.js',
    '/proj/node_modules/x/c.js',
    '/proj/node_modules/keep/d.js',
    '/other/e.js.map',
    '/PROJ/out/a.js',
    'c:/Users/[a]/f.js',
    'c:/Users/a/f.js',
    'foo/g.js',
    '/proj/.hidden/h.js',
  ];

  it('matches micromatch semantics', () => {
    // deterministic pseudo-random subsets and orders of patterns
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let i = 0; i < 300; i++) {
      const subset = patterns.filter(() => rand() < 0.4).sort(() => rand() - 0.5);
      if (!subset.length) {
        continue;
      }

      for (const nocase of [true, false]) {
        const options = { dot: true, nocase };
        const matcher = new GlobListMatcher(subset, options);
        for (const item of items) {
          expect(matcher.isMatch(item)).to.equal(
            micromatch([item], subset, options).length > 0,
            `${item} against ${JSON.stringify(subset)} (nocase=${nocase})`,
          );
        }
      }
    }
  });
});
