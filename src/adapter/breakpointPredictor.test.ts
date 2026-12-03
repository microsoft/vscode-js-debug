/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { FileGlobList, OutFiles } from '../common/fileGlobList';
import { Logger } from '../common/logging/logger';
import { upcastPartial } from '../common/objUtils';
import { ISourceMapFactory } from '../common/sourceMaps/sourceMapFactory';
import { ISearchStrategy, ISourcemapStreamOptions } from '../common/sourceMaps/sourceMapRepository';
import { ISourcePathResolver } from '../common/sourcePathResolver';
import { AnyLaunchConfiguration } from '../configuration';
import { GlobalBreakpointSearch } from './breakpointPredictor';
import { BreakpointPredictorCachedState } from './breakpointPredictorCache';

describe('GlobalBreakpointSearch', () => {
  const outFiles = new FileGlobList({
    rootPath: '/project',
    patterns: ['out/**/*.js'],
  }) as OutFiles;

  const setup = (fingerprint: string | undefined) => {
    const calls: ISourcemapStreamOptions<unknown, unknown>[] = [];
    const repo = upcastPartial<ISearchStrategy>({
      streamChildrenWithSourcemaps: async opts => {
        calls.push(opts as ISourcemapStreamOptions<unknown, unknown>);
        await new Promise(r => setTimeout(r, 10));
        return [];
      },
    });

    const create = (
      state = new BreakpointPredictorCachedState(
        {} as Partial<AnyLaunchConfiguration> as AnyLaunchConfiguration,
        Logger.null,
      ),
    ) =>
      new GlobalBreakpointSearch(
        outFiles,
        repo,
        Logger.null,
        upcastPartial<ISourceMapFactory>({}),
        upcastPartial<ISourcePathResolver>({ resolutionFingerprint: fingerprint }),
        state,
      );

    return { calls, create };
  };

  it('shares in-flight mappings between equivalent sessions', async () => {
    const { calls, create } = setup('fp1');
    await Promise.all([create().getMetadataForPaths(['/a']), create().getMetadataForPaths(['/a'])]);
    expect(calls).to.have.lengthOf(1);

    // not shared once completed
    await create().getMetadataForPaths(['/a']);
    expect(calls).to.have.lengthOf(2);
  });

  it('does not share mappings for different or unknown resolvers', async () => {
    const a = setup('fp-a');
    const b = setup('fp-b');
    await Promise.all([
      a.create().getMetadataForPaths(['/a']),
      b.create().getMetadataForPaths(['/a']),
    ]);
    expect(a.calls).to.have.lengthOf(1);
    expect(b.calls).to.have.lengthOf(1);

    const u = setup(undefined);
    await Promise.all([
      u.create().getMetadataForPaths(['/a']),
      u.create().getMetadataForPaths(['/a']),
    ]);
    expect(u.calls).to.have.lengthOf(2);
  });

  it('includes the resolver fingerprint in cache keys', async () => {
    const stored: string[] = [];
    class RecordingState extends BreakpointPredictorCachedState {
      public override store(key: string) {
        stored.push(key);
      }
    }

    const { calls, create } = setup('fp1');
    await create(
      new RecordingState(
        {} as Partial<AnyLaunchConfiguration> as AnyLaunchConfiguration,
        Logger.null,
      ),
    ).getMetadataForPaths(['/a']);
    calls[0].cache?.store('glob', { children: {} });
    expect(stored).to.deep.equal(['fp1glob']);
  });
});
