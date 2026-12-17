/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { closeSync, fstatSync, openSync, promises as fs, readSync } from 'fs';

export interface ISkimmedSourceMap {
  /** Raw top-level `sourceRoot`, or '' if missing / not a string. */
  sourceRoot: string;
  /**
   * Raw `sources` entries. For index (sectioned) maps, the concatenation of
   * each section map's `sources` in order. [] if `sources` is missing or not an array.
   */
  sources: (string | null)[];
}

const enum Ch {
  Tab = 0x09,
  LF = 0x0a,
  CR = 0x0d,
  Space = 0x20,
  Quote = 0x22,
  Hash = 0x23,
  CloseParen = 0x29,
  Plus = 0x2b,
  Comma = 0x2c,
  Minus = 0x2d,
  Dot = 0x2e,
  Slash = 0x2f,
  Zero = 0x30,
  Nine = 0x39,
  Colon = 0x3a,
  Equals = 0x3d,
  At = 0x40,
  UpperE = 0x45,
  LBracket = 0x5b,
  Backslash = 0x5c,
  RBracket = 0x5d,
  LowerE = 0x65,
  LBrace = 0x7b,
  RBrace = 0x7d,
}

const enum Key {
  Other,
  Sources,
  SourceRoot,
  Sections,
  Map,
  Url,
}

const enum St {
  /** Waiting for enough bytes to detect a BOM / XSSI prefix. */
  Prefix,
  /** Skipping the XSSI prefix up to the first newline. */
  SkipLine,
  /** Expecting a value. */
  Value,
  ObjKeyOrEnd,
  ObjKey,
  KeyString,
  ObjColon,
  ObjAfterValue,
  ArrValueOrEnd,
  ArrAfterValue,
  SkipString,
  SkipContainer,
  SkipNumber,
  SkipLiteral,
  Done,
}

const enum FrameKind {
  Map,
  Sections,
  Section,
}

interface ISectionsResult {
  /** True if the sections can't be handled by skimming (url sections, malformed sections). */
  bail: boolean;
  sources: (string | null)[];
}

interface IMapFrame {
  kind: FrameKind.Map;
  key: Key;
  sources: unknown;
  sourceRoot: unknown;
  sections: ISectionsResult | undefined;
}

interface ISectionsFrame {
  kind: FrameKind.Sections;
  result: ISectionsResult;
}

interface ISectionFrame {
  kind: FrameKind.Section;
  key: Key;
  sources: (string | null)[] | undefined;
  result: ISectionsResult;
}

type Frame = IMapFrame | ISectionsFrame | ISectionFrame;

const maxKeyLength = 256;
const literals = ['true', 'false', 'null'];

const isWhitespace = (c: number) => c === Ch.Space || c === Ch.LF || c === Ch.CR || c === Ch.Tab;

const isNumberChar = (c: number) =>
  (c >= Ch.Zero && c <= Ch.Nine) || c === Ch.Minus || c === Ch.Plus || c === Ch.Dot
  || c === Ch.LowerE || c === Ch.UpperE;

const toBuffer = (b: Uint8Array) =>
  Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength);

/**
 * Resumable skimmer state machine. Feed it chunks with {@link write} and call
 * {@link end} to get the result. Only the bytes of keys and of the `sources`
 * and `sourceRoot` values are accumulated; everything else is skipped.
 */
class SkimParser {
  private state = St.Prefix;
  private prefix: Buffer | undefined;
  private readonly frames: Frame[] = [];
  private root: IMapFrame | undefined;

  /** Absolute offset of the current chunk, for error messages. */
  private offset = 0;

  /** Whether the next byte inside a string is escaped (a backslash ended the last chunk). */
  private escaped = false;
  /** Bracket stack while skipping a container value. */
  private readonly skipStack: number[] = [];

  private literal = '';
  private literalIndex = 0;

  private keyParts: Buffer[] = [];
  private keyLength = 0;

  private captureKey = Key.Other;
  private captureParts: Buffer[] = [];
  private captureStart = 0;

  public write(input: Uint8Array) {
    this.process(toBuffer(input), false);
  }

  public end(): ISkimmedSourceMap | undefined {
    if (this.state === St.Prefix) {
      this.process(Buffer.alloc(0), true);
    }

    if (this.state !== St.Done || !this.root) {
      this.fail('unexpected end of input', 0);
    }

    const { sourceRoot, sources, sections } = this.root;
    const result = {
      sourceRoot: typeof sourceRoot === 'string' ? sourceRoot : '',
      sources: Array.isArray(sources) ? sources : [],
    };

    if (sections) {
      if (sections.bail) {
        return undefined;
      }
      result.sources = sections.sources;
    }

    return result;
  }

  private fail(message: string, pos: number): never {
    throw new Error(`Error skimming source map: ${message} at byte ${this.offset + pos}`);
  }

  private process(chunk: Buffer, final: boolean) {
    let p = 0;
    if (this.state === St.Prefix) {
      const prefix = this.prefix ? Buffer.concat([this.prefix, chunk]) : chunk;
      if (prefix.length < 6 && !final) {
        this.prefix = Buffer.from(prefix);
        return;
      }

      this.prefix = undefined;
      chunk = prefix;
      p = this.consumePrefix(chunk);
    }

    if (this.captureKey !== Key.Other) {
      this.captureStart = p;
    }

    const len = chunk.length;
    while (p < len) {
      switch (this.state) {
        case St.SkipContainer:
          p = this.skipContainer(chunk, p);
          break;
        case St.SkipString: {
          const e = this.scanString(chunk, p);
          if (e === -1) {
            p = len;
          } else if (this.skipStack.length) {
            p = e;
            this.state = St.SkipContainer;
          } else {
            p = e;
            this.valueDone(chunk, p);
          }
          break;
        }
        case St.KeyString: {
          const e = this.scanString(chunk, p);
          const end = e === -1 ? len : e - 1;
          if (this.keyLength + end - p <= maxKeyLength) {
            this.keyParts.push(Buffer.from(chunk.subarray(p, end)));
          }
          this.keyLength += end - p;
          if (e === -1) {
            p = len;
          } else {
            p = e;
            (this.frames[this.frames.length - 1] as IMapFrame | ISectionFrame).key = this
              .classifyKey();
            this.state = St.ObjColon;
          }
          break;
        }
        case St.SkipNumber:
          p = this.skipNumber(chunk, p);
          break;
        case St.SkipLiteral:
          p = this.skipLiteral(chunk, p);
          break;
        case St.SkipLine: {
          const nl = chunk.indexOf(Ch.LF, p);
          if (nl === -1) {
            p = len;
          } else {
            p = nl;
            this.state = St.Value;
          }
          break;
        }
        default: {
          const c = chunk[p];
          if (isWhitespace(c)) {
            p++;
          } else {
            p = this.structural(chunk, c, p);
          }
        }
      }
    }

    if (this.captureKey !== Key.Other) {
      this.captureParts.push(Buffer.from(chunk.subarray(this.captureStart, len)));
    }
    this.offset += len;
  }

  private consumePrefix(buf: Buffer) {
    let p = 0;
    if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      p = 3;
    }

    // XSSI prefix, see RootSourceMapFactory.parseSourceMapDirect
    if (buf[p] === Ch.CloseParen && buf[p + 1] === Ch.RBracket && buf[p + 2] === Ch.RBrace) {
      this.state = St.SkipLine;
    } else {
      this.state = St.Value;
    }

    return p;
  }

  /** Handles a non-whitespace byte in a structural state. Returns the new position. */
  private structural(chunk: Buffer, c: number, p: number): number {
    switch (this.state) {
      case St.Value:
        return this.beginValue(chunk, c, p);
      case St.ObjKeyOrEnd:
        if (c === Ch.RBrace) {
          this.closeFrame(chunk, p + 1);
          return p + 1;
        }
      // fall through
      case St.ObjKey:
        if (c !== Ch.Quote) {
          this.fail('expected string key', p);
        }
        this.state = St.KeyString;
        this.escaped = false;
        this.keyParts = [];
        this.keyLength = 0;
        return p + 1;
      case St.ObjColon:
        if (c !== Ch.Colon) {
          this.fail('expected :', p);
        }
        this.state = St.Value;
        return p + 1;
      case St.ObjAfterValue:
        if (c === Ch.Comma) {
          this.state = St.ObjKey;
        } else if (c === Ch.RBrace) {
          this.closeFrame(chunk, p + 1);
        } else {
          this.fail('expected , or }', p);
        }
        return p + 1;
      case St.ArrValueOrEnd:
        if (c === Ch.RBracket) {
          this.closeFrame(chunk, p + 1);
          return p + 1;
        }
        return this.beginValue(chunk, c, p);
      case St.ArrAfterValue:
        if (c === Ch.Comma) {
          this.state = St.Value;
        } else if (c === Ch.RBracket) {
          this.closeFrame(chunk, p + 1);
        } else {
          this.fail('expected , or ]', p);
        }
        return p + 1;
      case St.Done:
        return this.fail('unexpected data after JSON', p);
      default:
        throw new Error(`unexpected state ${this.state}`);
    }
  }

  private beginValue(chunk: Buffer, c: number, p: number): number {
    const top = this.frames[this.frames.length - 1];
    if (!top) {
      if (c !== Ch.LBrace) {
        this.fail('expected object', p);
      }
      this.pushMap();
      return p + 1;
    }

    switch (top.kind) {
      case FrameKind.Map:
        if (top.key === Key.Sources || top.key === Key.SourceRoot) {
          this.captureKey = top.key;
          this.captureParts = [];
          this.captureStart = p;
        } else if (top.key === Key.Sections) {
          if (c === Ch.LBracket) {
            top.sections = { bail: false, sources: [] };
            this.frames.push({ kind: FrameKind.Sections, result: top.sections });
            this.state = St.ArrValueOrEnd;
            return p + 1;
          }
          top.sections = { bail: true, sources: [] };
        }
        break;
      case FrameKind.Section:
        if (top.key === Key.Map) {
          top.sources = undefined;
          if (c === Ch.LBrace) {
            this.pushMap();
            return p + 1;
          }
        } else if (top.key === Key.Url) {
          top.result.bail = true;
        }
        break;
      case FrameKind.Sections:
        if (c === Ch.LBrace) {
          this.frames.push({
            kind: FrameKind.Section,
            key: Key.Other,
            sources: undefined,
            result: top.result,
          });
          this.state = St.ObjKeyOrEnd;
          return p + 1;
        }
        top.result.bail = true;
        break;
    }

    return this.startSkip(chunk, c, p);
  }

  private pushMap() {
    this.frames.push({
      kind: FrameKind.Map,
      key: Key.Other,
      sources: undefined,
      sourceRoot: undefined,
      sections: undefined,
    });
    this.state = St.ObjKeyOrEnd;
  }

  private startSkip(chunk: Buffer, c: number, p: number): number {
    if (c === Ch.Quote) {
      this.state = St.SkipString;
      this.escaped = false;
      return p + 1;
    } else if (c === Ch.LBrace || c === Ch.LBracket) {
      this.skipStack.push(c);
      this.state = St.SkipContainer;
      return p + 1;
    } else if (c === Ch.Minus || (c >= Ch.Zero && c <= Ch.Nine)) {
      this.state = St.SkipNumber;
      return p + 1;
    }

    const literal = literals.find(l => l.charCodeAt(0) === c);
    if (!literal) {
      this.fail('unexpected token', p);
    }
    this.literal = literal;
    this.literalIndex = 1;
    this.state = St.SkipLiteral;
    return p + 1;
  }

  /**
   * Scans for the end of a string, starting inside it. Returns the position
   * after the closing quote, or -1 if the string continues past the chunk.
   */
  private scanString(chunk: Buffer, p: number): number {
    const len = chunk.length;
    if (this.escaped) {
      if (p >= len) {
        return -1;
      }
      p++;
      this.escaped = false;
    }

    let from = p;
    while (true) {
      const q = chunk.indexOf(Ch.Quote, from);
      if (q === -1) {
        let i = len - 1;
        while (i >= p && chunk[i] === Ch.Backslash) {
          i--;
        }
        this.escaped = (len - 1 - i) % 2 === 1;
        return -1;
      }

      let i = q - 1;
      while (i >= p && chunk[i] === Ch.Backslash) {
        i--;
      }
      if ((q - 1 - i) % 2 === 0) {
        return q + 1;
      }
      from = q + 1;
    }
  }

  private skipContainer(chunk: Buffer, p: number): number {
    const stack = this.skipStack;
    const len = chunk.length;
    while (p < len) {
      const c = chunk[p++];
      if (c === Ch.Quote) {
        this.escaped = false;
        const e = this.scanString(chunk, p);
        if (e === -1) {
          this.state = St.SkipString;
          return len;
        }
        p = e;
      } else if (c === Ch.LBrace || c === Ch.LBracket) {
        stack.push(c);
      } else if (c === Ch.RBrace || c === Ch.RBracket) {
        // brackets/braces differ by 2 in ASCII
        if (stack.pop() !== c - 2) {
          this.fail('mismatched bracket', p - 1);
        }
        if (!stack.length) {
          this.valueDone(chunk, p);
          return p;
        }
      }
    }
    return p;
  }

  private skipNumber(chunk: Buffer, p: number): number {
    const len = chunk.length;
    while (p < len) {
      const c = chunk[p];
      if (isNumberChar(c)) {
        p++;
      } else if (c === Ch.Comma || c === Ch.RBrace || c === Ch.RBracket || isWhitespace(c)) {
        this.valueDone(chunk, p);
        return p;
      } else {
        this.fail('unexpected token in number', p);
      }
    }
    return p;
  }

  private skipLiteral(chunk: Buffer, p: number): number {
    const len = chunk.length;
    const literal = this.literal;
    while (p < len && this.literalIndex < literal.length) {
      if (chunk[p] !== literal.charCodeAt(this.literalIndex)) {
        this.fail('unexpected token', p);
      }
      p++;
      this.literalIndex++;
    }

    if (this.literalIndex === literal.length) {
      this.valueDone(chunk, p);
    }
    return p;
  }

  private classifyKey(): Key {
    if (this.keyLength > maxKeyLength) {
      return Key.Other;
    }

    const bytes = this.keyParts.length === 1 ? this.keyParts[0] : Buffer.concat(this.keyParts);
    let key: string;
    if (bytes.includes(Ch.Backslash)) {
      key = JSON.parse('"' + bytes.toString('utf8') + '"');
    } else if (
      bytes.length === 3 || bytes.length === 7 || bytes.length === 8 || bytes.length === 10
    ) {
      key = bytes.toString('latin1');
    } else {
      return Key.Other;
    }

    switch (key) {
      case 'sources':
        return Key.Sources;
      case 'sourceRoot':
        return Key.SourceRoot;
      case 'sections':
        return Key.Sections;
      case 'map':
        return Key.Map;
      case 'url':
        return Key.Url;
      default:
        return Key.Other;
    }
  }

  /** Called when a value ends at position `p` in the chunk. */
  private valueDone(chunk: Buffer, p: number) {
    if (this.captureKey !== Key.Other) {
      const parts = this.captureParts;
      parts.push(chunk.subarray(this.captureStart, p));
      const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      const value = JSON.parse(bytes.toString('utf8'));
      const top = this.frames[this.frames.length - 1] as IMapFrame;
      if (this.captureKey === Key.Sources) {
        top.sources = value;
      } else {
        top.sourceRoot = value;
      }
      this.captureKey = Key.Other;
      this.captureParts = [];
    }

    this.afterValue();
  }

  private afterValue() {
    const top = this.frames[this.frames.length - 1];
    if (!top) {
      this.state = St.Done;
    } else if (top.kind === FrameKind.Sections) {
      this.state = St.ArrAfterValue;
    } else {
      this.state = St.ObjAfterValue;
    }
  }

  private closeFrame(chunk: Buffer, p: number) {
    const frame = this.frames.pop()!;
    const parent = this.frames[this.frames.length - 1];
    switch (frame.kind) {
      case FrameKind.Map:
        if (!parent) {
          this.root = frame;
        } else if (parent.kind === FrameKind.Section) {
          if (frame.sections) {
            // nested index maps aren't valid; let the full parser deal with it
            parent.result.bail = true;
          } else if (Array.isArray(frame.sources)) {
            parent.sources = frame.sources;
          }
        }
        break;
      case FrameKind.Section:
        if (frame.sources) {
          for (const s of frame.sources) {
            frame.result.sources.push(s);
          }
        } else {
          frame.result.bail = true;
        }
        break;
      case FrameKind.Sections:
        break;
    }

    this.afterValue();
  }
}

/**
 * Extracts sourceRoot and sources from UTF-8 encoded sourcemap JSON bytes, skipping
 * over all other values (mappings, sourcesContent, names, x_* etc) structurally without
 * materializing them. Returns `undefined` if the map is an index map containing a section
 * with a `url` (caller falls back to a full parse). Throws an Error on malformed JSON in
 * the parts it scans.
 */
export function skimSourceMap(bytes: Uint8Array): ISkimmedSourceMap | undefined {
  const parser = new SkimParser();
  parser.write(bytes);
  return parser.end();
}

/**
 * Streaming version of {@link skimSourceMap}. Only keys and the `sources` and
 * `sourceRoot` values are buffered (copied), so chunk buffers may be reused
 * by the producer once they've been yielded.
 */
export async function skimSourceMapStream(
  chunks: AsyncIterable<Uint8Array>,
): Promise<ISkimmedSourceMap | undefined> {
  const parser = new SkimParser();
  for await (const chunk of chunks) {
    parser.write(chunk);
  }
  return parser.end();
}

/** Size of the tail window read first when looking for a sourceMappingURL. */
const tailWindowSize = 64 * 1024;
/**
 * Size of reads when streaming. Larger than a typical stream highWaterMark
 * since per-read overhead dominates with small reads.
 */
const streamChunkSize = 256 * 1024;

/**
 * A read request yielded by IO-agnostic file operations. The driver sends back
 * the bytes read, which are shorter than `length` only at EOF.
 */
interface IReadRequest {
  position: number;
  length: number;
  /**
   * If true, the returned bytes are only used until the next read, so the
   * driver may return a view of a shared buffer.
   */
  reuse: boolean;
}

/**
 * A file operation written once and run by either the {@link runFileOp} or
 * {@link runFileOpSync} driver. It receives the file size and yields reads.
 */
type FileOp<T> = Generator<IReadRequest, T, Buffer>;

/** Shared read buffer for the sync driver, which can't be re-entered. */
let syncBuffer = Buffer.allocUnsafe(0);
/** Pool of read buffers for concurrent async operations. */
const asyncBufferPool: Buffer[] = [];
const maxPooledBuffers = 16;

const growBuffer = (buf: Buffer | undefined, length: number) =>
  buf && buf.length >= length
    ? buf
    : Buffer.allocUnsafe(Math.max(length, streamChunkSize + markerSpan));

function readFullySync(fd: number, buf: Buffer, length: number, position: number) {
  let read = 0;
  while (read < length) {
    const bytesRead = readSync(fd, buf, read, length - read, position + read);
    if (bytesRead === 0) {
      break;
    }
    read += bytesRead;
  }
  return read;
}

async function readFully(handle: fs.FileHandle, buf: Buffer, length: number, position: number) {
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buf, read, length - read, position + read);
    if (bytesRead === 0) {
      break;
    }
    read += bytesRead;
  }
  return read;
}

/** Runs the file operation synchronously. Throws if the file can't be read. */
function runFileOpSync<T>(path: string, op: (size: number) => FileOp<T>): T {
  const fd = openSync(path, 'r');
  try {
    const gen = op(fstatSync(fd).size);
    let next = gen.next();
    while (!next.done) {
      const { position, length, reuse } = next.value;
      let buf: Buffer;
      if (reuse) {
        syncBuffer = growBuffer(syncBuffer, length);
        buf = syncBuffer;
      } else {
        buf = Buffer.allocUnsafe(length);
      }
      const read = readFullySync(fd, buf, length, position);
      next = gen.next(buf.subarray(0, read));
    }
    return next.value;
  } finally {
    closeSync(fd);
  }
}

/** Runs the file operation asynchronously. Rejects if the file can't be read. */
async function runFileOp<T>(path: string, op: (size: number) => FileOp<T>): Promise<T> {
  const handle = await fs.open(path, 'r');
  let shared = asyncBufferPool.pop();
  try {
    const gen = op((await handle.stat()).size);
    let next = gen.next();
    while (!next.done) {
      const { position, length, reuse } = next.value;
      let buf: Buffer;
      if (reuse) {
        shared = growBuffer(shared, length);
        buf = shared;
      } else {
        buf = Buffer.allocUnsafe(length);
      }
      const read = await readFully(handle, buf, length, position);
      next = gen.next(buf.subarray(0, read));
    }
    return next.value;
  } finally {
    if (shared && asyncBufferPool.length < maxPooledBuffers) {
      asyncBufferPool.push(shared);
    }
    await handle.close();
  }
}

function* skimSourceMapFileOp(): FileOp<ISkimmedSourceMap | undefined> {
  const parser = new SkimParser();
  let position = 0;
  while (true) {
    const buf: Buffer = yield { position, length: streamChunkSize, reuse: true };
    if (!buf.length) {
      return parser.end();
    }
    parser.write(buf);
    position += buf.length;
  }
}

/**
 * Skims the sourcemap file at the given path, reading it in chunks into a
 * reused buffer.
 */
export function skimSourceMapFile(path: string): Promise<ISkimmedSourceMap | undefined> {
  return runFileOp(path, skimSourceMapFileOp);
}

/** Synchronous version of {@link skimSourceMapFile}. */
export function skimSourceMapFileSync(path: string): ISkimmedSourceMap | undefined {
  return runFileOpSync(path, skimSourceMapFileOp);
}

const sourceMappingUrlName = Buffer.from('sourceMappingURL');
/** Length of the `//# ` prefix plus the `sourceMappingURL` name. */
const markerSpan = 4 + sourceMappingUrlName.length;

/**
 * Validates the occurrence of `sourceMappingURL` at `pos`, returning the
 * position of the expected `=`, or -1 if it's not a valid comment.
 */
function validateMarker(buf: Buffer, pos: number, length: number) {
  const p = pos - 4;
  // Check for a /\/[\/*][@#][ \t]/ regexp (length of 4) before found name.
  if (buf[p] !== Ch.Slash || buf[p + 1] !== Ch.Slash) return -1;
  if (buf[p + 2] !== Ch.Hash && buf[p + 2] !== Ch.At) return -1;
  if (buf[p + 3] !== Ch.Space && buf[p + 3] !== Ch.Tab) return -1;
  const equalSignPos = pos + sourceMappingUrlName.length;
  if (equalSignPos < length && buf[equalSignPos] !== Ch.Equals) return -1;
  return equalSignPos;
}

/**
 * Finds the byte range of the raw (untrimmed) sourceMappingURL value in the
 * buffer. `conclusive` is false if the search hit the start of the buffer,
 * such that a match may exist in data preceding the buffer.
 */
function findSourceMappingUrlRange(
  buf: Buffer,
): { start: number; end: number; conclusive: true } | { conclusive: false } {
  const length = buf.length;
  let pos = length;
  while (true) {
    pos = buf.lastIndexOf(sourceMappingUrlName, pos);
    if (pos < 4) {
      return { conclusive: false };
    }

    const equalSignPos = validateMarker(buf, pos, length);
    if (equalSignPos === -1) {
      pos -= 4;
      continue;
    }

    const start = Math.min(equalSignPos + 1, length);
    const nl = buf.indexOf(Ch.LF, start);
    return { start, end: nl === -1 ? length : nl, conclusive: true };
  }
}

/**
 * Byte-level equivalent of `parseSourceMappingUrl` in src/common/sourceUtils.ts.
 */
export function parseSourceMappingUrlFromBuffer(buf: Buffer): string | undefined {
  const r = findSourceMappingUrlRange(buf);
  return r.conclusive ? buf.toString('utf8', r.start, r.end).trim() : undefined;
}

/**
 * Reads the file from `start` until the next newline or EOF, calling
 * `onChunk` with each chunk. If `reuse` is set, chunks are only valid
 * during the callback.
 */
function* readLineOp(
  start: number,
  size: number,
  reuse: boolean,
  onChunk: (chunk: Buffer) => void,
): FileOp<void> {
  let position = start;
  while (position < size) {
    const length = Math.min(streamChunkSize, size - position);
    const buf: Buffer = yield { position, length, reuse };
    if (!buf.length) {
      return;
    }
    const nl = buf.indexOf(Ch.LF);
    if (nl !== -1) {
      onChunk(buf.subarray(0, nl));
      return;
    }
    onChunk(buf);
    position += buf.length;
  }
}

function* readLineBytesOp(start: number, size: number): FileOp<Buffer> {
  const parts: Buffer[] = [];
  yield* readLineOp(start, size, false, chunk => parts.push(chunk));
  return Buffer.concat(parts);
}

interface ILocatedUrl {
  /** File offset of the raw URL value (the byte after `=`). */
  start: number;
  /**
   * Raw bytes of the value up to the newline, if they were already read.
   * Only valid until the next read.
   */
  bytes?: Buffer;
}

/**
 * Finds the location of the sourceMappingURL in the file, with the same
 * semantics as `parseSourceMappingUrl`. Reads the tail of the file first, then
 * scans backwards in windows, so the whole file is never held in memory.
 */
function* locateSourceMappingUrlOp(size: number): FileOp<ILocatedUrl | undefined> {
  const tailStart = Math.max(0, size - tailWindowSize);
  const tail: Buffer = yield { position: tailStart, length: size - tailStart, reuse: true };
  const r = findSourceMappingUrlRange(tail);
  if (r.conclusive) {
    return { start: tailStart + r.start, bytes: tail.subarray(r.start, r.end) };
  }

  // Scan earlier windows. Each window owns the matches whose 4-byte prefix
  // starts in [windowStart, nextStart), and extends `markerSpan` bytes past
  // `nextStart` so that those matches (and their `=`) are fully contained.
  let nextStart = tailStart;
  while (nextStart > 0) {
    const windowStart = Math.max(0, nextStart - streamChunkSize);
    const windowEnd = Math.min(size, nextStart + markerSpan);
    const buf: Buffer = yield {
      position: windowStart,
      length: windowEnd - windowStart,
      reuse: true,
    };
    const fileEndInWindow = windowStart + buf.length === size ? buf.length : Infinity;

    let pos = buf.length;
    while (true) {
      pos = buf.lastIndexOf(sourceMappingUrlName, pos);
      if (pos === -1) {
        break;
      }
      if (pos < 4) {
        if (windowStart === 0) {
          return undefined;
        }
        break;
      }

      if (windowStart + pos - 4 < nextStart) {
        const equalSignPos = validateMarker(buf, pos, fileEndInWindow);
        if (equalSignPos !== -1) {
          const start = Math.min(equalSignPos + 1, buf.length);
          const nl = buf.indexOf(Ch.LF, start);
          return {
            start: windowStart + start,
            bytes: nl !== -1
              ? buf.subarray(start, nl)
              : windowEnd === size
              ? buf.subarray(start)
              : undefined,
          };
        }
      }
      pos -= 4;
    }

    nextStart = windowStart;
  }

  return undefined;
}

function* readSourceMappingUrlOp(size: number): FileOp<string | undefined> {
  const loc = yield* locateSourceMappingUrlOp(size);
  if (!loc) {
    return undefined;
  }
  const bytes = loc.bytes ?? (yield* readLineBytesOp(loc.start, size));
  return bytes.toString('utf8').trim();
}

/**
 * Reads the sourceMappingURL of a compiled file on disk, reading only the tail
 * of the file where possible. Returns the same as
 * `parseSourceMappingUrl(await readFile(path, 'utf8'))`.
 */
export function readSourceMappingUrl(path: string): Promise<string | undefined> {
  return runFileOp(path, readSourceMappingUrlOp);
}

/** Synchronous version of {@link readSourceMappingUrl}. */
export function readSourceMappingUrlSync(path: string): string | undefined {
  return runFileOpSync(path, readSourceMappingUrlOp);
}

const isDataUri = (s: string) => s.startsWith('data:');

const isBase64Meta = (meta: string) =>
  meta.split(';').some((m, i) => i > 0 && m.toLowerCase() === 'base64');

/**
 * Decodes a `data:` URI to its bytes. Supports `;base64` and percent-encoded payloads.
 */
export function decodeDataUri(uri: string): Buffer {
  if (!/^data:/i.test(uri)) {
    throw new TypeError('URI is not a data URI');
  }

  const comma = uri.indexOf(',');
  if (comma === -1) {
    throw new TypeError('Malformed data URI');
  }

  const payload = uri.slice(comma + 1);
  if (isBase64Meta(uri.slice(5, comma))) {
    return Buffer.from(payload, 'base64');
  }

  try {
    return Buffer.from(decodeURIComponent(payload), 'utf8');
  } catch {
    // malformed percent-encoding, decode leniently
    return Buffer.from(unescape(payload), 'latin1');
  }
}

/** Thrown by the {@link Base64StreamDecoder} when it can't match `Buffer.from(s, 'base64')`. */
class Base64Bail extends Error {}

const nonBase64Re = /[^A-Za-z0-9+/\-_]/;
const base64WhitespaceRe = /[ \t\r\n\f\v]/g;

/**
 * Incremental base64 decoder that yields the same bytes as
 * `Buffer.from(wholeString, 'base64')`, keeping 4-character quanta aligned
 * across chunks. Bails on characters where Node's decoder behavior is subtle.
 */
export class Base64StreamDecoder {
  private carry = '';
  private done = false;

  /** Decodes the next chunk of base64 text. Returns undefined if there's no output yet. */
  public push(chunk: Buffer | string): Buffer | undefined {
    if (this.done) {
      return undefined;
    }

    let text = typeof chunk === 'string' ? chunk : chunk.toString('latin1');
    if (nonBase64Re.test(text)) {
      const eq = text.indexOf('=');
      if (eq !== -1) {
        // Node stops decoding at the first padding character
        text = text.slice(0, eq);
        this.done = true;
      }
      text = text.replace(base64WhitespaceRe, '');
      if (nonBase64Re.test(text)) {
        throw new Base64Bail();
      }
    }

    text = this.carry + text;
    const usable = text.length - (text.length % 4);
    this.carry = text.slice(usable);
    return usable ? Buffer.from(text.slice(0, usable), 'base64') : undefined;
  }

  /** Flushes any remaining partial quantum. */
  public end(): Buffer {
    const out = Buffer.from(this.carry, 'base64');
    this.carry = '';
    return out;
  }
}

/**
 * Result of {@link skimCompiledFileSync}. Structured-cloneable, so it can be
 * posted from a worker thread.
 */
export type SerializableCompiledFileSourceMap =
  | { inline: false; url: string }
  | {
    inline: true;
    /** Skimmed inline map, or undefined if it's an index map that needs a full parse. */
    skimmed: ISkimmedSourceMap | undefined;
  };

export type CompiledFileSourceMap =
  | Extract<SerializableCompiledFileSourceMap, { inline: false }>
  | (Extract<SerializableCompiledFileSourceMap, { inline: true }> & {
    /** Reads the full data URI, for when a full parse of the map is needed. */
    readUrl(): Promise<string | undefined>;
  });

/** Max bytes of the data URI header (`data:...,`) to look at before giving up on streaming. */
const maxDataUriHeader = 1024;

const compiledFromUrl = (url: string): SerializableCompiledFileSourceMap =>
  isDataUri(url)
    ? { inline: true, skimmed: skimSourceMap(decodeDataUri(url)) }
    : { inline: false, url };

function* skimCompiledFileOp(size: number): FileOp<SerializableCompiledFileSourceMap | undefined> {
  const loc = yield* locateSourceMappingUrlOp(size);
  if (!loc) {
    return undefined;
  }
  if (loc.bytes) {
    return compiledFromUrl(loc.bytes.toString('utf8').trim());
  }

  const headBytes: Buffer = yield {
    position: loc.start,
    length: Math.min(maxDataUriHeader, size - loc.start),
    reuse: true,
  };
  const head = headBytes.toString('utf8');
  const trimmed = head.trimStart();
  const leading = head.slice(0, head.length - trimmed.length);
  const comma = trimmed.indexOf(',');
  const header = comma === -1 ? '' : trimmed.slice(0, comma + 1);
  if (
    !isDataUri(trimmed) || comma === -1 || leading.includes('\n')
    || !/^[\x20-\x7e]*$/.test(header)
    || !isBase64Meta(header.slice(5, -1))
  ) {
    return compiledFromUrl((yield* readLineBytesOp(loc.start, size)).toString('utf8').trim());
  }

  const payloadStart = loc.start + Buffer.byteLength(leading) + header.length;
  const parser = new SkimParser();
  const decoder = new Base64StreamDecoder();
  try {
    yield* readLineOp(payloadStart, size, true, chunk => {
      const bytes = decoder.push(chunk);
      if (bytes) {
        parser.write(bytes);
      }
    });
    parser.write(decoder.end());
  } catch (e) {
    if (e instanceof Base64Bail) {
      return compiledFromUrl((yield* readLineBytesOp(loc.start, size)).toString('utf8').trim());
    }
    throw e;
  }

  return { inline: true, skimmed: parser.end() };
}

/**
 * Finds the sourceMappingURL of the compiled file at `path` (with the same
 * semantics as {@link readSourceMappingUrl}). If it's an inline data URI, the
 * map is skimmed without materializing the URI or decoded map as a whole.
 * Returns undefined if there's no sourceMappingURL. Rejects if the file can't
 * be read or the inline map is malformed.
 */
export async function skimCompiledFile(path: string): Promise<CompiledFileSourceMap | undefined> {
  const result = await runFileOp(path, skimCompiledFileOp);
  return result?.inline ? { ...result, readUrl: () => readSourceMappingUrl(path) } : result;
}

/**
 * Synchronous version of {@link skimCompiledFile}, for use in worker threads.
 * Reads go into a shared module-level buffer. Throws if the file can't be read
 * or the inline map is malformed.
 */
export function skimCompiledFileSync(path: string): SerializableCompiledFileSourceMap | undefined {
  return runFileOpSync(path, skimCompiledFileOp);
}
