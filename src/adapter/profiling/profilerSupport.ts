/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import type Cdp from '../../cdp/api';
import type { AnyLaunchConfiguration } from '../../configuration';
import type { IProfilerCtor } from '.';

/**
 * Tracks which profilers a debug target supports. Only definite answers are
 * cached; if a check is inconclusive (e.g. it timed out), it's retried the
 * next time support is requested.
 */
export class ProfilerSupport {
  private readonly known = new Map<string, boolean>();

  constructor(
    private readonly ctors: ReadonlyArray<IProfilerCtor>,
    private readonly launchConfig: AnyLaunchConfiguration,
    private readonly cdp: Cdp.Api,
  ) {}

  /**
   * Gets whether the target supports the profiler, or undefined if that
   * couldn't be determined right now.
   */
  public async isSupported(ctor: IProfilerCtor): Promise<boolean | undefined> {
    if (!ctor.canApplyTo(this.launchConfig)) {
      return false;
    }

    if (!ctor.isSupported) {
      return true;
    }

    const known = this.known.get(ctor.type);
    if (known !== undefined) {
      return known;
    }

    const result = await ctor.isSupported(this.cdp).catch(() => undefined);
    if (result !== undefined) {
      this.known.set(ctor.type, result);
    }

    return result;
  }

  /**
   * Gets the types of profilers the target is known to support. Profilers
   * whose support couldn't be determined are left out, and checked again on
   * the next call.
   */
  public async getSupportedTypes() {
    const supported = await Promise.all(this.ctors.map(ctor => this.isSupported(ctor)));
    return this.ctors.filter((_, i) => supported[i] === true).map(ctor => ctor.type);
  }
}
