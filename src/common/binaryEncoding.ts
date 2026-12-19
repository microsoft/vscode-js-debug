/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

const defaultChunkSize = 64 * 1024;

/**
 * Simple binary writer that accumulates data in a list of chunks, so that
 * arbitrarily large outputs can be produced without allocating a single
 * contiguous string or buffer.
 */
export class BinaryWriter {
  private readonly chunks: Buffer[] = [];
  private current: Buffer;
  private pos = 0;
  private written = 0;

  constructor(private readonly chunkSize = defaultChunkSize) {
    this.current = Buffer.allocUnsafe(chunkSize);
  }

  /** Total number of bytes written so far. */
  public get length() {
    return this.written + this.pos;
  }

  public u8(value: number) {
    this.ensure(1);
    this.current[this.pos++] = value;
  }

  /** Writes a non-negative integer (up to 2^53) as a LEB128 varint. */
  public uint(value: number) {
    this.ensure(8);
    while (value >= 0x80) {
      this.current[this.pos++] = (value % 0x80) | 0x80;
      value = Math.floor(value / 0x80);
    }
    this.current[this.pos++] = value;
  }

  public f64(value: number) {
    this.ensure(8);
    this.current.writeDoubleLE(value, this.pos);
    this.pos += 8;
  }

  /** Writes a length-prefixed UTF-8 string. */
  public string(value: string) {
    const byteLength = Buffer.byteLength(value);
    this.uint(byteLength);
    if (byteLength > this.chunkSize) {
      this.flush();
      this.chunks.push(Buffer.from(value, 'utf8'));
      this.written += byteLength;
    } else {
      this.ensure(byteLength);
      this.pos += this.current.write(value, this.pos, 'utf8');
    }
  }

  /** Raw bytes. */
  public bytes(value: Uint8Array) {
    this.flush();
    this.chunks.push(Buffer.from(value));
    this.written += value.length;
  }

  /** Returns the written data as a list of buffers. The writer should not be used afterwards. */
  public finish(): Buffer[] {
    this.flush();
    return this.chunks;
  }

  private ensure(bytes: number) {
    if (this.pos + bytes > this.current.length) {
      this.flush();
      this.current = Buffer.allocUnsafe(Math.max(this.chunkSize, bytes));
    }
  }

  private flush() {
    if (this.pos > 0) {
      this.chunks.push(this.current.subarray(0, this.pos));
      this.written += this.pos;
      this.current = Buffer.allocUnsafe(this.chunkSize);
      this.pos = 0;
    }
  }
}

/**
 * Reader for data written by the {@link BinaryWriter}. Throws a RangeError
 * if reading past the end of the data.
 */
export class BinaryReader {
  private pos = 0;

  constructor(private readonly buf: Buffer) {}

  /** Gets whether all data has been read. */
  public get done() {
    return this.pos >= this.buf.length;
  }

  public u8() {
    this.check(1);
    return this.buf[this.pos++];
  }

  public uint() {
    let result = 0;
    let multiplier = 1;
    while (true) {
      const byte = this.u8();
      result += (byte & 0x7f) * multiplier;
      if (byte < 0x80) {
        return result;
      }
      multiplier *= 0x80;
    }
  }

  public f64() {
    this.check(8);
    const value = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return value;
  }

  public string() {
    const length = this.uint();
    this.check(length);
    const value = this.buf.toString('utf8', this.pos, this.pos + length);
    this.pos += length;
    return value;
  }

  public bytes(length: number) {
    this.check(length);
    const value = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return value;
  }

  private check(length: number) {
    if (this.pos + length > this.buf.length) {
      throw new RangeError('Unexpected end of binary data');
    }
  }
}
