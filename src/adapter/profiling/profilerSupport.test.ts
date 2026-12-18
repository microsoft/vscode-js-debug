/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import Cdp from '../../cdp/api';
import { ProtocolError } from '../../cdp/connection';
import { AnyLaunchConfiguration } from '../../configuration';
import { IProfilerCtor } from '.';
import { ProfilerSupport } from './profilerSupport';
import { TraceProfiler } from './traceProfiler';

describe('ProfilerSupport', () => {
  const fakeCdp = (sendOrDie: () => Promise<object>) =>
    ({ session: { sendOrDie } }) as unknown as Cdp.Api;

  const makeSupport = (results: (boolean | undefined)[]) => {
    let calls = 0;
    const ctor = {
      type: 'checked',
      canApplyTo: () => true,
      isSupported: async () => results[calls++],
    } as unknown as IProfilerCtor;
    const always = { type: 'always', canApplyTo: () => true } as unknown as IProfilerCtor;
    const support = new ProfilerSupport(
      [always, ctor],
      {} as AnyLaunchConfiguration,
      fakeCdp(async () => ({})),
    );
    return { support, ctor, getCalls: () => calls };
  };

  it('checks again after an inconclusive result, then caches', async () => {
    const { support, getCalls } = makeSupport([undefined, true, false]);
    expect(await support.getSupportedTypes()).to.deep.equal(['always']);
    expect(await support.getSupportedTypes()).to.deep.equal(['always', 'checked']);
    expect(await support.getSupportedTypes()).to.deep.equal(['always', 'checked']);
    expect(getCalls()).to.equal(2);
  });

  it('caches a definite lack of support', async () => {
    const { support, ctor, getCalls } = makeSupport([false, true]);
    expect(await support.isSupported(ctor)).to.equal(false);
    expect(await support.isSupported(ctor)).to.equal(false);
    expect(getCalls()).to.equal(1);
  });

  describe('trace support', () => {
    const cdpError = (code: number) =>
      new ProtocolError('Tracing.getCategories').setCause(code, '');

    it('is supported when the target answers', async () => {
      expect(await TraceProfiler.isSupported(fakeCdp(async () => ({ categories: [] })))).to.equal(
        true,
      );
    });

    it('is unsupported when the method is not found', async () => {
      const cdp = fakeCdp(() => Promise.reject(cdpError(-32601)));
      expect(await TraceProfiler.isSupported(cdp)).to.equal(false);
    });

    it('is unknown on other errors', async () => {
      const cdp = fakeCdp(() => Promise.reject(cdpError(-32000)));
      expect(await TraceProfiler.isSupported(cdp)).to.be.undefined;
    });

    it('is unknown on a timeout, and supported once the target answers', async () => {
      let answer = false;
      const cdp = fakeCdp(() =>
        answer ? Promise.resolve({ categories: [] }) : new Promise<object>(() => undefined)
      );
      const trace = {
        type: TraceProfiler.type,
        canApplyTo: () => true,
        isSupported: (c: Cdp.Api) => TraceProfiler.isSupported(c, 10),
      } as unknown as IProfilerCtor;
      const support = new ProfilerSupport([trace], {} as AnyLaunchConfiguration, cdp);

      expect(await support.isSupported(trace)).to.be.undefined;
      expect(await support.getSupportedTypes()).to.deep.equal([]);
      answer = true;
      expect(await support.getSupportedTypes()).to.deep.equal(['trace']);
    });
  });
});
