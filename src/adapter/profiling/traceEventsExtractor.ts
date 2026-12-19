/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

const enum Mode {
  /** Looking for the event array. */
  Seek,
  /** Copying the contents of the event array. */
  Copy,
  /** Finished copying the event array, ignoring the rest of the input. */
  Done,
}

const interestingChar = /["[\]{}:]/g;
const stringEnd = /["\\]/g;

/**
 * Incrementally extracts the contents of the event array from a JSON trace,
 * which is either `{ "traceEvents": [...], ...other }` or a bare array of
 * events. This lets a trace be re-wrapped and written to disk in chunks
 * without parsing or buffering the whole thing, which can be hundreds of MBs.
 *
 * The output of all `push` calls concatenated is the raw text between the
 * brackets of the event array, e.g. `{"name":"a"},\n{"name":"b"}`.
 */
export class TraceEventsExtractor {
  private mode = Mode.Seek;
  private depth = 0;
  private inString = false;
  private escaped = false;
  /** Contents of the string currently being read at depth 1, if any. */
  private stringBuffer: string | undefined;
  /** Last string read at depth 1, and whether a colon followed it. */
  private lastKey: string | undefined;
  private sawColon = false;
  /** Depth at which the event array ends. */
  private copyUntilDepth = 0;

  /**
   * Whether the event array was found and fully read.
   */
  public get isComplete() {
    return this.mode === Mode.Done;
  }

  /**
   * Pushes a chunk of the trace, returning the part of it that's within the
   * event array.
   */
  public push(chunk: string): string {
    let output = '';
    let copyFrom = this.mode === Mode.Copy ? 0 : -1;
    let i = 0;

    while (i < chunk.length && this.mode !== Mode.Done) {
      if (this.inString) {
        if (this.escaped) {
          this.escaped = false;
          if (this.stringBuffer !== undefined) {
            this.stringBuffer += '\\' + chunk[i];
          }
          i++;
          continue;
        }

        stringEnd.lastIndex = i;
        const m = stringEnd.exec(chunk);
        const end = m ? m.index : chunk.length;
        if (this.stringBuffer !== undefined) {
          this.stringBuffer += chunk.slice(i, end);
        }

        if (!m) {
          break;
        }

        if (m[0] === '\\') {
          this.escaped = true;
        } else {
          this.inString = false;
          if (this.stringBuffer !== undefined) {
            this.lastKey = this.stringBuffer;
            this.sawColon = false;
            this.stringBuffer = undefined;
          }
        }

        i = end + 1;
        continue;
      }

      interestingChar.lastIndex = i;
      const m = interestingChar.exec(chunk);
      if (!m) {
        break;
      }

      i = m.index + 1;
      switch (m[0]) {
        case '"':
          this.inString = true;
          if (this.mode === Mode.Seek && this.depth === 1) {
            this.stringBuffer = '';
          }
          break;
        case ':':
          if (this.depth === 1) {
            this.sawColon = true;
          }
          break;
        case '[':
        case '{':
          if (
            this.mode === Mode.Seek
            && m[0] === '['
            && (this.depth === 0
              || (this.depth === 1 && this.sawColon && this.lastKey === 'traceEvents'))
          ) {
            this.mode = Mode.Copy;
            this.copyUntilDepth = this.depth;
            copyFrom = i;
          }
          this.depth++;
          break;
        case ']':
        case '}':
          this.depth--;
          if (this.depth === 1) {
            this.lastKey = undefined;
            this.sawColon = false;
          }
          if (this.mode === Mode.Copy && this.depth === this.copyUntilDepth) {
            output += chunk.slice(copyFrom, m.index);
            copyFrom = -1;
            this.mode = Mode.Done;
          }
          break;
      }
    }

    if (this.mode === Mode.Copy && copyFrom !== -1) {
      output += chunk.slice(copyFrom);
    }

    return output;
  }
}
