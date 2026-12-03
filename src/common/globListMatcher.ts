/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import micromatch from 'micromatch';

type ResultMatcher = (input: string, returnObject: true) => {
  isMatch: boolean;
  state: { negated?: boolean; negatedExtglob?: boolean };
};

/**
 * Precompiled equivalent of `micromatch([item], patterns, options).length > 0`.
 * `micromatch()` compiles every pattern on each call, which is expensive
 * when done for every source in every sourcemap.
 */
export class GlobListMatcher {
  private readonly matchers: { test: (input: string) => boolean; negated: boolean }[];
  private readonly allNegated: boolean;

  constructor(patterns: readonly string[], options: micromatch.Options) {
    this.matchers = patterns.map(pattern => {
      const test = micromatch.matcher(pattern, options);
      const { state } = (test as unknown as ResultMatcher)('', true);
      return { test, negated: !!(state.negated || state.negatedExtglob) };
    });
    this.allNegated = this.matchers.every(m => m.negated);
  }

  public isMatch(item: string) {
    // mirrors the keep/omit logic in micromatch()
    let keep = false;
    let omit = false;
    for (const { test, negated } of this.matchers) {
      const matched = test(item);
      if (negated ? matched : !matched) {
        continue;
      }

      if (negated) {
        omit = true;
      } else {
        omit = false;
        keep = true;
      }
    }

    return (this.allNegated || keep) && !omit;
  }
}
