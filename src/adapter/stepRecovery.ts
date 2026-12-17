/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import Cdp from '../cdp/api';
import { ILogger, LogTag } from '../common/logging';

/**
 * The most breakpoints used to recover one step. V8 takes noticeably long to
 * set and remove them as the number grows.
 */
export const maxRecoveryBreakpoints = 200;

/** `getPossibleBreakpoints` returns no more than this many locations. */
const maxPossibleBreakpoints = 1000;

const locationKey = (l: Cdp.Debugger.Location) => `${l.scriptId}:${l.lineNumber}:${l.columnNumber}`;

const functionKey = (frame: Cdp.Debugger.CallFrame) =>
  frame.functionLocation ? locationKey(frame.functionLocation) : undefined;

/**
 * Stands in for a step over or step out which V8 cancelled because it paused
 * on a breakpoint that we don't want to stop at.
 *
 * This sets breakpoints on the break locations of the function the step should
 * finish in, and only accepts a hit once the stack has unwound far enough. A
 * single breakpoint on a guessed "next" location would not do, since execution
 * can continue anywhere in that function: on the same line, at a `return`, or
 * in a `catch` block.
 *
 * Note: if the target function throws out and nothing pauses afterwards, these
 * breakpoints remain set until the next pause; a subsequent call to the same
 * function at the same or a smaller stack depth passes {@link canFinishAt} and
 * stops with reason `step`.
 */
export class StepRecovery {
  /**
   * Sets recovery breakpoints for a step which may finish in the first of the
   * `targetFrames`, which are followed by the frames below it at the time the
   * step started. Returns undefined if the step can't be recovered.
   */
  public static async create(
    cdp: Cdp.Api,
    callFrames: ReadonlyArray<Cdp.Debugger.CallFrame>,
    targetFrames: ReadonlyArray<Cdp.Debugger.CallFrame>,
    logger?: ILogger,
  ): Promise<StepRecovery | undefined> {
    // We may have paused somewhere unrelated to the step, such as in another
    // async continuation. Only recover if the step's frames are still there.
    const offset = callFrames.length - targetFrames.length;
    if (
      offset < 0
      || targetFrames.some((f, i) => functionKey(f) !== functionKey(callFrames[offset + i]))
    ) {
      logger?.info(LogTag.Runtime, 'Skipping step recovery: stack does not match target frames');
      return undefined;
    }

    // Other callers are left alone: some run very often during a step, such as
    // `require` hooks, and each hit costs a pause.
    const frame = callFrames[offset];
    if (!frame?.functionLocation || frame.url.startsWith('node:')) {
      logger?.info(LogTag.Runtime, 'Skipping step recovery: unsupported target frame', {
        url: frame?.url,
      });
      return undefined;
    }

    const locations = await breakLocations(cdp, frame, logger);
    if (!locations) {
      return undefined;
    }

    const set = await Promise.all(
      locations.map(({ scriptId, lineNumber, columnNumber }) =>
        cdp.Debugger.setBreakpoint({ location: { scriptId, lineNumber, columnNumber } })
      ),
    );
    const ids = set.flatMap(bp => bp ? [bp.breakpointId] : []);

    return ids.length
      ? new StepRecovery(cdp, targetFrames.length, functionKey(frame), new Set(ids))
      : undefined;
  }

  private constructor(
    private readonly cdp: Cdp.Api,
    private readonly targetFrameDepth: number,
    private readonly targetFunction: string | undefined,
    private readonly breakpointIds: ReadonlySet<Cdp.Debugger.BreakpointId>,
  ) {}

  /** Whether the breakpoint is one that was set to recover the step. */
  public owns(breakpointId: Cdp.Debugger.BreakpointId) {
    return this.breakpointIds.has(breakpointId);
  }

  /** Whether the step can finish with the given call stack. */
  public canFinishAt(callFrames: ReadonlyArray<Cdp.Debugger.CallFrame>) {
    return callFrames.length <= this.targetFrameDepth
      && functionKey(callFrames[0]) === this.targetFunction;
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
 * Gets the break locations of the frame's function. Returns undefined if there
 * are more than `maxRecoveryBreakpoints`, or if we can't tell that we have all
 * of them: breakpoints on only some could be missed by the step, and then stop
 * a much later call of the function.
 */
async function breakLocations(
  cdp: Cdp.Api,
  frame: Cdp.Debugger.CallFrame,
  logger?: ILogger,
) {
  // `restrictToFunction` picks the innermost function containing `start`. We
  // can't pass the function's own location: a nested function can start at the
  // same position, for example at the very beginning of a module.
  const fromStart = async (start: Cdp.Debugger.Location) => {
    const result = await cdp.Debugger.getPossibleBreakpoints({ start, restrictToFunction: true });
    // `debugger` statements pause on their own, and we must not swallow them.
    return result?.locations.filter(l => l.type !== 'debuggerStatement') ?? [];
  };

  const own = await fromStart(frame.location);
  if (own.length > maxRecoveryBreakpoints) {
    logger?.info(LogTag.Runtime, 'Skipping step recovery: too many break locations in frame', {
      count: own.length,
      max: maxRecoveryBreakpoints,
      url: frame.url,
    });
    return undefined;
  }

  // Locations before the current one can be reached again, e.g. in a loop.
  // This includes those of nested functions, which we have to filter out.
  const before = await cdp.Debugger.getPossibleBreakpoints({
    start: frame.functionLocation!,
    end: frame.location,
  });
  if (!before || before.locations.length >= maxPossibleBreakpoints) {
    logger?.info(LogTag.Runtime, 'Skipping step recovery: too many preceding break locations', {
      count: before?.locations.length,
      max: maxPossibleBreakpoints,
      url: frame.url,
    });
    return undefined;
  }

  const afterKeys = new Set(own.map(locationKey));
  let unknown = before.locations;
  while (unknown.length) {
    const group = await fromStart(unknown[0]);
    const groupKeys = new Set([unknown[0], ...group].map(locationKey));
    if (group.some(l => afterKeys.has(locationKey(l)))) {
      own.push(
        ...unknown.filter(l => l.type !== 'debuggerStatement' && groupKeys.has(locationKey(l))),
      );
      if (own.length > maxRecoveryBreakpoints) {
        logger?.info(LogTag.Runtime, 'Skipping step recovery: too many break locations in frame', {
          count: own.length,
          max: maxRecoveryBreakpoints,
          url: frame.url,
        });
        return undefined;
      }
    }

    unknown = unknown.filter(l => !groupKeys.has(locationKey(l)));
  }

  return own;
}
