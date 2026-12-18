/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { TraceEventsExtractor } from './traceEventsExtractor';

describe('TraceEventsExtractor', () => {
  const events = [
    { name: 'a', args: { data: { frames: [{ url: 'x"]}[{' }] } } },
    { name: 'traceEvents', args: { s: '\\"traceEvents":[' } },
    { name: 'c', ph: 'M' },
  ];

  /** Extracts the events by pushing the input in chunks of every size. */
  const extractAll = (input: string) => {
    const results = new Set<string>();
    for (let size = 1; size <= input.length; size++) {
      const extractor = new TraceEventsExtractor();
      let output = '';
      for (let i = 0; i < input.length; i += size) {
        output += extractor.push(input.slice(i, i + size));
      }

      expect(extractor.isComplete).to.equal(true, `incomplete with chunk size ${size}`);
      results.add(output);
    }

    expect(results.size).to.equal(1);
    return JSON.parse(`[${[...results][0]}]`);
  };

  it('extracts events from an object', () => {
    const input = JSON.stringify({ traceEvents: events, metadata: { 'traceEvents': [1] } });
    expect(extractAll(input)).to.deep.equal(events);
  });

  it('extracts events when other keys come first', () => {
    const input = JSON.stringify({
      metadata: { traceEvents: [1], list: [[]], s: 'traceEvents' },
      other: 'traceEvents',
      traceEvents: events,
    });
    expect(extractAll(input)).to.deep.equal(events);
  });

  it('extracts events from a formatted object', () => {
    const input = `{ "traceEvents" :\n [\n${events.map(e => JSON.stringify(e)).join(',\n')}\n] }`;
    expect(extractAll(input)).to.deep.equal(events);
  });

  it('extracts events from an array', () => {
    expect(extractAll(JSON.stringify(events))).to.deep.equal(events);
  });

  it('extracts empty events', () => {
    expect(extractAll('{"traceEvents":[]}')).to.deep.equal([]);
  });

  it('is incomplete for truncated or unexpected input', () => {
    for (const input of ['{"traceEvents":[{"a":1}', '{"other":[1]}', '{"traceEvents":{}}']) {
      const extractor = new TraceEventsExtractor();
      extractor.push(input);
      expect(extractor.isComplete).to.equal(false, input);
    }
  });
});
