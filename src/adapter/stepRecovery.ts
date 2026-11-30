/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import Cdp from '../cdp/api';

/**
 * The most breakpoints used to recover one step. V8 takes noticeably long to
 * set and remove them as the number grows.
 */
export const maxRecoveryBreakpoints = 200;

const locationKey = (l: Cdp.Debugger.Location) => `${l.scriptId}:${l.lineNumber}:${l.columnNumber}`;

const functionKey = (frame: Cdp.Debugger.CallFrame) =>
  frame.functionLocation ? locationKey(frame.functionLocation) : undefined;

/**
 * Stands in for a step over or step out which V8 cancelled because it paused
 * on a breakpoint that we don't want to stop at.
 *
 * Similar to what V8 does for its own steps, this sets breakpoints on the break
 * locations of the functions the step could finish in, and only accepts a hit
 * once the stack has unwound far enough. A single breakpoint on a guessed
 * "next" location would not do, since execution can continue anywhere in the
 * caller: on the same line, past a `return`, or in a `catch` block.
 */
export class StepRecovery {
  /**
   * Sets recovery breakpoints for a step which may finish once the stack is at
   * most `targetFrameDepth` frames deep. Returns undefined if there's no
   * function that the step could finish in.
   */
  public static async create(
    cdp: Cdp.Api,
    callFrames: ReadonlyArray<Cdp.Debugger.CallFrame>,
    targetFrameDepth: number,
  ): Promise<StepRecovery | undefined> {
    // Frames lower in the stack are included as exceptions can unwind into
    // them, but the nearest frames get first claim on the breakpoints.
    const frames = callFrames
      .slice(Math.max(0, callFrames.length - targetFrameDepth))
      .filter(f => f.functionLocation && !f.url.startsWith('node:'));

    const functions = new Set<string | undefined>();
    const locations = new Map<string, Cdp.Debugger.Location>();
    for (const frame of frames) {
      const remaining = maxRecoveryBreakpoints - locations.size;
      if (remaining <= 0) {
        break;
      }

      if (functions.has(functionKey(frame))) {
        continue;
      }

      functions.add(functionKey(frame));
      for (
        const { scriptId, lineNumber, columnNumber } of await breakLocations(
          cdp,
          frame,
          remaining,
        )
      ) {
        const location = { scriptId, lineNumber, columnNumber };
        locations.set(locationKey(location), location);
      }
    }

    const set = await Promise.all(
      [...locations.values()].map(location => cdp.Debugger.setBreakpoint({ location })),
    );
    const ids = set.flatMap(bp => bp ? [bp.breakpointId] : []);

    return ids.length
      ? new StepRecovery(cdp, targetFrameDepth, functions, new Set(ids))
      : undefined;
  }

  private constructor(
    private readonly cdp: Cdp.Api,
    private readonly targetFrameDepth: number,
    private readonly functions: ReadonlySet<string | undefined>,
    private readonly breakpointIds: ReadonlySet<Cdp.Debugger.BreakpointId>,
  ) {}

  /** Whether the breakpoint is one that was set to recover the step. */
  public owns(breakpointId: Cdp.Debugger.BreakpointId) {
    return this.breakpointIds.has(breakpointId);
  }

  /** Whether the step can finish with the given call stack. */
  public canFinishAt(callFrames: ReadonlyArray<Cdp.Debugger.CallFrame>) {
    return callFrames.length <= this.targetFrameDepth
      && this.functions.has(functionKey(callFrames[0]));
  }

  /** Removes the recovery breakpoints. */
  public async dispose() {
    await Promise.all(
      [...this.breakpointIds].map(breakpointId =>
        this.cdp.Debugger.removeBreakpoint({ breakpointId })
      ),
    );
  }
}

/**
 * Gets up to `limit` break locations of the frame's function, preferring those
 * which follow its current location.
 */
async function breakLocations(cdp: Cdp.Api, frame: Cdp.Debugger.CallFrame, limit: number) {
  // `restrictToFunction` picks the innermost function containing `start`. We
  // can't pass the function's own location: a nested function can start at the
  // same position, for example at the very beginning of a module.
  const fromStart = async (start: Cdp.Debugger.Location) => {
    const result = await cdp.Debugger.getPossibleBreakpoints({ start, restrictToFunction: true });
    // `debugger` statements pause on their own, and we must not swallow them.
    return result?.locations.filter(l => l.type !== 'debuggerStatement') ?? [];
  };

  const after = await fromStart(frame.location);
  if (after.length >= limit) {
    // Keep the function's return, if we have it, so that the step can't run
    // past the end of a large function.
    const end = after.filter(l => l.type === 'return').pop();
    return end ? [...after.slice(0, limit - 1), end] : after.slice(0, limit);
  }

  // Locations before the current one can be reached again, e.g. in a loop.
  // This includes those of nested functions, which we have to filter out.
  const before = await cdp.Debugger.getPossibleBreakpoints({
    start: frame.functionLocation!,
    end: frame.location,
  });
  let unknown = before?.locations ?? [];
  if (unknown.length > limit - after.length) {
    return after;
  }

  const own = [...after];
  const afterKeys = new Set(after.map(locationKey));
  while (unknown.length) {
    const group = await fromStart(unknown[0]);
    const groupKeys = new Set([unknown[0], ...group].map(locationKey));
    if (group.some(l => afterKeys.has(locationKey(l)))) {
      own.push(
        ...unknown.filter(l => l.type !== 'debuggerStatement' && groupKeys.has(locationKey(l))),
      );
    }

    unknown = unknown.filter(l => !groupKeys.has(locationKey(l)));
  }

  return own;
}
