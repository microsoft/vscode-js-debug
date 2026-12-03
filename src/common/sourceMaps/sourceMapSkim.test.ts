/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

import { expect } from 'chai';
import { promises as fs } from 'fs';
import { join } from 'path';
import { getTestDir } from '../../test/createFileTree';
import { parseSourceMappingUrl } from '../sourceUtils';
import {
  Base64StreamDecoder,
  CompiledFileSourceMap,
  decodeDataUri,
  parseSourceMappingUrlFromBuffer,
  readSourceMappingUrl,
  readSourceMappingUrlSync,
  SerializableCompiledFileSourceMap,
  skimCompiledFile,
  skimCompiledFileSync,
  skimSourceMap,
  skimSourceMapFile,
  skimSourceMapFileSync,
  skimSourceMapStream,
} from './sourceMapSkim';

/** Runs file-based tests through both the async and sync IO drivers. */
const drivers = [
  { name: 'async', skimSourceMapFile, readSourceMappingUrl, skimCompiledFile },
  {
    name: 'sync',
    skimSourceMapFile: async (p: string) => skimSourceMapFileSync(p),
    readSourceMappingUrl: async (p: string) => readSourceMappingUrlSync(p),
    skimCompiledFile: async (p: string) => skimCompiledFileSync(p),
  },
];

const rejects = (p: Promise<unknown>) => p.then(() => false, () => true);

/** Inputs passed to `skim`, re-run later through every chunking. */
const fixtures: string[] = [];

const skim = (str: string) => {
  fixtures.push(str);
  return skimSourceMap(Buffer.from(str, 'utf8'));
};

const chunked = (bytes: Buffer, size: number) => {
  const chunks: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += size) {
    chunks.push(bytes.subarray(i, i + size));
  }
  return chunks;
};

const skimChunks = (chunks: Uint8Array[]) =>
  skimSourceMapStream(
    (async function*() {
      yield* chunks;
    })(),
  );

const settle = <T>(fn: () => T) => {
  try {
    return { value: fn() };
  } catch {
    return 'throws';
  }
};

describe('sourceMapSkim', () => {
  describe('skimSourceMap', () => {
    it('reads a basic map', () => {
      expect(
        skim(JSON.stringify({
          version: 3,
          sourceRoot: '/root',
          sources: ['a.ts', 'b.ts'],
          names: ['x'],
          mappings: 'AAAA',
        })),
      ).to.deep.equal({ sourceRoot: '/root', sources: ['a.ts', 'b.ts'] });
    });

    it('handles key order variants', () => {
      expect(skim('{"mappings":"AAAA;BBBB","names":[],"sources":["a.ts"],"version":3}'))
        .to.deep.equal({ sourceRoot: '', sources: ['a.ts'] });
      expect(skim('{"sources":["a.ts"],"mappings":"","sourceRoot":"r/"}'))
        .to.deep.equal({ sourceRoot: 'r/', sources: ['a.ts'] });
    });

    it('handles whitespace', () => {
      expect(skim(' \r\n\t{ "sources" : [ "a" , null ] ,\n"x" : { "y" : [ 1 , true ] } } \n'))
        .to.deep.equal({ sourceRoot: '', sources: ['a', null] });
    });

    it('handles escapes in keys and values', () => {
      expect(skim('{"sour\\u0063es":["a\\"b","c\\\\","\\u00e9"],"sourc\\u0065Root":"r\\/"}'))
        .to.deep.equal({ sourceRoot: 'r/', sources: ['a"b', 'c\\', 'é'] });
    });

    it('skips strings with escaped quotes and backslashes', () => {
      const map = {
        mappings: 'a\\\\',
        x: '\\"',
        y: ['"', '\\', '\\\\"', '}]', '{['],
        z: { '"}': '\\', 'sources': ['nope'] },
        sources: ['a.ts'],
        sourcesContent: ['const s = "\\"}]"; // sources: ["x"]'],
      };
      expect(skim(JSON.stringify(map))).to.deep.equal({ sourceRoot: '', sources: ['a.ts'] });
    });

    it('handles nulls and non-ascii in sources', () => {
      expect(skim(JSON.stringify({ sources: [null, 'ü/日本.ts', null] })))
        .to.deep.equal({ sourceRoot: '', sources: [null, 'ü/日本.ts', null] });
    });

    it('handles missing or invalid sources/sourceRoot', () => {
      expect(skim('{"mappings":""}')).to.deep.equal({ sourceRoot: '', sources: [] });
      expect(skim('{}')).to.deep.equal({ sourceRoot: '', sources: [] });
      expect(skim('{"sources":"a","sourceRoot":42}')).to.deep.equal({
        sourceRoot: '',
        sources: [],
      });
      expect(skim('{"sources":null,"sourceRoot":null}')).to.deep.equal({
        sourceRoot: '',
        sources: [],
      });
    });

    it('uses the last duplicate key', () => {
      expect(skim('{"sources":["a"],"sourceRoot":"x","sources":["b"],"sourceRoot":"y"}'))
        .to.deep.equal({ sourceRoot: 'y', sources: ['b'] });
    });

    it('handles BOM and XSSI prefix', () => {
      const json = '{"sources":["a"]}';
      expect(skim('\ufeff' + json)).to.deep.equal({ sourceRoot: '', sources: ['a'] });
      expect(skim(")]}'\n" + json)).to.deep.equal({ sourceRoot: '', sources: ['a'] });
      expect(skim(')]}\n' + json)).to.deep.equal({ sourceRoot: '', sources: ['a'] });
      expect(skim("\ufeff)]}'\n" + json)).to.deep.equal({ sourceRoot: '', sources: ['a'] });
    });

    it('accepts non-Buffer Uint8Arrays', () => {
      const bytes = new TextEncoder().encode('xx{"sources":["a"]}');
      expect(skimSourceMap(bytes.subarray(2))).to.deep.equal({ sourceRoot: '', sources: ['a'] });
    });

    it('handles index maps', () => {
      const map = {
        version: 3,
        sourceRoot: 'root/',
        sections: [
          {
            offset: { line: 0, column: 0 },
            map: { version: 3, sourceRoot: 'ignored/', sources: ['a.ts', null], mappings: 'A' },
          },
          { map: { version: 3, sources: [], mappings: '' }, offset: { line: 1, column: 0 } },
          { offset: { line: 2, column: 0 }, map: { sources: ['b.ts'], names: ['"]}'] } },
        ],
        sources: ['ignored.ts'],
      };
      expect(skim(JSON.stringify(map))).to.deep.equal({
        sourceRoot: 'root/',
        sources: ['a.ts', null, 'b.ts'],
      });
    });

    it('returns undefined for index maps with url sections', () => {
      const map = {
        sections: [
          { offset: { line: 0, column: 0 }, map: { sources: ['a.ts'] } },
          { offset: { line: 1, column: 0 }, url: 'b.js.map' },
        ],
      };
      expect(skim(JSON.stringify(map))).to.be.undefined;
    });

    it('throws on malformed JSON', () => {
      const bad = [
        '',
        '[]',
        '{',
        '{"sources"}',
        '{"sources":["a"]',
        '{"sources":["a"],}',
        '{"mappings":"abc}',
        '{"mappings":"abc\\"}',
        '{"x":[1,2}',
        '{"x":{"y":1]}',
        '{"x":tru}',
        '{"x":nulll}',
        '{"x":abc}',
        '{"sources":["a"]} x',
        '{"sources":["a",]}',
        ')]}',
        '{"a":1 "b":2}',
      ];
      for (const str of bad) {
        expect(() => skim(str), str).to.throw();
      }
    });

    describe('randomized', () => {
      let seed = 42;
      const random = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
      };
      const pick = <T>(arr: readonly T[]): T => arr[Math.floor(random() * arr.length)];
      const chars = ['a', '"', '\\', '}', ']', '{', '[', ',', ':', ' ', '\n', '\u0001', 'é', '😀'];
      const randomString = () => {
        let s = '';
        const len = Math.floor(random() * 8);
        for (let i = 0; i < len; i++) {
          s += pick(chars);
        }
        return s;
      };
      const randomValue = (depth: number): unknown => {
        const r = random();
        if (depth > 3 || r < 0.4) {
          return pick([
            () => randomString(),
            () => Math.floor(random() * 1e6) / (random() < 0.5 ? 1 : 1000) - 500,
            () => true,
            () => false,
            () => null,
          ])();
        } else if (r < 0.7) {
          return Array.from({ length: Math.floor(random() * 4) }, () => randomValue(depth + 1));
        } else {
          const obj: Record<string, unknown> = {};
          const n = Math.floor(random() * 4);
          for (let i = 0; i < n; i++) {
            obj[pick(['sources', 'sourceRoot', 'url', 'map', randomString()])] = randomValue(
              depth + 1,
            );
          }
          return obj;
        }
      };
      const randomSources = () =>
        random() < 0.1
          ? randomValue(0)
          : Array.from({ length: Math.floor(random() * 5) }, () =>
            random() < 0.2 ? null : randomString());

      const shuffle = (entries: [string, unknown][]) => {
        for (let i = entries.length - 1; i > 0; i--) {
          const j = Math.floor(random() * (i + 1));
          [entries[i], entries[j]] = [entries[j], entries[i]];
        }
        return Object.fromEntries(entries);
      };

      const randomMap = (allowSections: boolean): Record<string, unknown> => {
        const entries: [string, unknown][] = [];
        if (random() < 0.8) entries.push(['sources', randomSources()]);
        if (random() < 0.5) entries.push(['sourceRoot', random() < 0.8 ? randomString() : 1]);
        entries.push(['mappings', randomString()]);
        entries.push(['sourcesContent', [randomString(), randomValue(0)]]);
        entries.push(['names', randomValue(0)]);
        entries.push(['x_' + randomString(), randomValue(0)]);
        if (allowSections && random() < 0.3) {
          entries.push([
            'sections',
            Array.from({ length: Math.floor(random() * 3) }, () => {
              const section: [string, unknown][] = [['offset', { line: 0, column: 0 }]];
              if (random() < 0.1) {
                section.push(['url', randomString()]);
              } else {
                const map = randomMap(false);
                map.sources = Array.isArray(map.sources) ? map.sources : [];
                section.push(['map', map]);
              }
              return shuffle(section);
            }),
          ]);
        }
        return shuffle(entries);
      };

      const expected = (map: Record<string, unknown>) => {
        const sourceRoot = typeof map.sourceRoot === 'string' ? map.sourceRoot : '';
        if (map.sections) {
          const sections = map.sections as Record<string, unknown>[];
          if (sections.some(s => 'url' in s)) {
            return undefined;
          }
          return {
            sourceRoot,
            sources: sections.flatMap(s => (s.map as { sources: string[] }).sources),
          };
        }
        return { sourceRoot, sources: Array.isArray(map.sources) ? map.sources : [] };
      };

      it('matches JSON.parse', async () => {
        for (let i = 0; i < 2000; i++) {
          const map = randomMap(true);
          const json = JSON.stringify(map, null, random() < 0.5 ? undefined : pick([1, '\t']));
          const bytes = Buffer.from(json);
          const expectedResult = expected(JSON.parse(json));
          expect(skimSourceMap(bytes), json).to.deep.equal(expectedResult);
          for (const size of [1, 2, 3, 1 + Math.floor(random() * bytes.length)]) {
            expect(await skimChunks(chunked(bytes, size)), `${json} @ ${size}`).to.deep.equal(
              expectedResult,
            );
          }
        }
      });
    });

    // Runs every fixture used above through every chunk size, and through
    // every two-way split, comparing against the single-chunk result.
    it('gives identical results for all chunkings', async () => {
      expect(fixtures.length).to.be.greaterThan(30);
      for (const fixture of fixtures) {
        const bytes = Buffer.from(fixture);
        const expected = settle(() => skimSourceMap(bytes));
        const chunkings: Buffer[][] = [];
        for (let size = 1; size <= bytes.length; size++) {
          chunkings.push(chunked(bytes, size));
        }
        for (let split = 0; split <= bytes.length; split++) {
          chunkings.push([bytes.subarray(0, split), bytes.subarray(split)]);
        }
        for (const chunks of chunkings) {
          const actual = await skimChunks(chunks).then(
            value => ({ value }),
            () => 'throws',
          );
          expect(actual, `${fixture} @ ${chunks.map(c => c.length)}`).to.deep.equal(expected);
        }

        // producer reusing a single buffer for every chunk
        for (let size = 1; size <= bytes.length; size++) {
          const shared = Buffer.alloc(size);
          const actual = await skimSourceMapStream(
            (async function*() {
              for (const chunk of chunked(bytes, size)) {
                chunk.copy(shared);
                yield shared.subarray(0, chunk.length);
                shared.fill(0);
              }
            })(),
          ).then(value => ({ value }), () => 'throws');
          expect(actual, `reused ${fixture} @ ${size}`).to.deep.equal(expected);
        }
      }
    });
  });

  describe('skimSourceMapFile', () => {
    const dir = getTestDir();
    after(() => fs.rm(dir, { recursive: true, force: true }));

    const path = join(dir, 'large.js.map');
    const map = {
      version: 3,
      sourcesContent: Array.from({ length: 50 }, (_, i) => `"\\${'x'.repeat(10_000 + i)}é`),
      mappings: 'AAAA;'.repeat(100_000),
      sources: Array.from({ length: 50 }, (_, i) => `src/日本${i}.ts`),
      sourceRoot: 'root/',
    };

    before(async () => {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path, '\ufeff' + JSON.stringify(map));
    });

    for (const driver of drivers) {
      describe(driver.name, () => {
        it('skims a large map from disk', async () => {
          expect(await driver.skimSourceMapFile(path)).to.deep.equal({
            sourceRoot: 'root/',
            sources: map.sources,
          });
        });

        it('rejects for missing files', async () => {
          expect(await rejects(driver.skimSourceMapFile(join(dir, 'does-not-exist.map')))).to.be
            .true;
        });
      });
    }
  });

  describe('Base64StreamDecoder', () => {
    const decodeChunked = (text: string, size: number) => {
      const decoder = new Base64StreamDecoder();
      const out: Buffer[] = [];
      for (let i = 0; i < text.length; i += size) {
        const b = decoder.push(Buffer.from(text.slice(i, i + size), 'latin1'));
        if (b) out.push(b);
      }
      out.push(decoder.end());
      return Buffer.concat(out);
    };

    const inputs = [
      '',
      'YQ',
      'YWJ',
      'YWJj',
      'YQ==',
      'YWI=',
      'YQ==YQ==',
      'YWJj ZGVm\r\n',
      'YW\r\nJj\tZG',
      'Y-_Q',
      'YWJjZA=garbage */',
      Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256)).toString('base64'),
      Buffer.from('{"sources":["日本"]}').toString('base64url'),
    ];

    for (const input of inputs) {
      it(JSON.stringify(input.slice(0, 40)), () => {
        const expected = Buffer.from(input, 'base64');
        for (let size = 1; size <= Math.max(1, input.length); size++) {
          expect(decodeChunked(input, size).equals(expected), `size ${size}`).to.be.true;
        }
      });
    }

    it('bails on unexpected characters', () => {
      expect(() => new Base64StreamDecoder().push('YW*Jj')).to.throw();
    });
  });

  describe('parseSourceMappingUrlFromBuffer', () => {
    const cases = [
      '',
      'foo',
      'sourceMappingURL=foo',
      '//# sourceMappingURL=foo.js.map',
      '//@ sourceMappingURL=foo.js.map',
      '//#\tsourceMappingURL=foo.js.map',
      '/*# sourceMappingURL=foo.js.map */',
      'code();\n//# sourceMappingURL=a.map\n//# sourceMappingURL=b.map\n',
      'code();\n//# sourceMappingURL=a.map\n// sourceMappingURL=b.map\n',
      'code();\n//# sourceMappingURL=a.map\n//# sourceMappingURL b.map\n',
      'code();\n//# sourceMappingURL=a.map\n//# sourceMappingURL',
      '//# sourceMappingURL',
      '//# sourceMappingURL=',
      '//# sourceMappingURL=  spaced.map  \t\r\n',
      '//# sourceMappingURL=crlf.map\r\nmore',
      '//# sourceMappingURL=ünï/日本.map',
      'é//# sourceMappingURL=x.map',
      'éé sourceMappingURL=x.map',
      '//# sourceMappingURL=x.map\u00a0\u2028',
      '\ufeff//# sourceMappingURL=data:application/json;base64,eyJ9',
      'xx//# sourceMappingURL=a.map //# sourceMappingURL=b.map',
      'sourceMappingURLsourceMappingURL',
      '//# sourceMappingURLsourceMappingURL=x',
    ];

    for (const c of cases) {
      it(JSON.stringify(c), () => {
        expect(parseSourceMappingUrlFromBuffer(Buffer.from(c))).to.equal(
          parseSourceMappingUrl(c),
        );
      });
    }
  });

  describe('readSourceMappingUrl', () => {
    const dir = getTestDir();
    const files: Record<string, string> = {};
    const filler = (n: number) => 'x'.repeat(n);
    const bigInline = 'data:application/json;base64,'
      + Buffer.from(JSON.stringify({ sources: [filler(100_000)] })).toString('base64');

    files['small.js'] = 'code();\n//# sourceMappingURL=small.js.map\n';
    files['empty.js'] = '';
    files['large.js'] = filler(200_000) + '\n//# sourceMappingURL=large.js.map';
    files['bigInline.js'] = 'code();\n//# sourceMappingURL=' + bigInline + '\n';
    files['none.js'] = filler(100_000) + '\n// nothing here\n';
    files['early.js'] = '//# sourceMappingURL=early.map\n' + filler(100_000);
    files['nonAscii.js'] = 'ü'.repeat(50_000) + '\n//# sourceMappingURL=日本.map\n';
    files['decoy.js'] = '//# sourceMappingURL=real.map\n' + filler(100_000)
      + '\n// sourceMappingURL=fake.map';
    // marker straddling or near the start of the 64KB tail window
    for (const offset of [-30, -18, -16, -15, -14, -4, -3, -1, 0, 1, 3, 4, 5]) {
      const tail = '//# sourceMappingURL=boundary.map\n';
      const rest = filler(64 * 1024 - tail.length - offset);
      files[`boundary${offset}.js`] = filler(1000) + tail + rest;
    }
    // markers around the boundaries of the windows used to scan backwards
    const size = 600_000;
    for (const boundary of [size - 64 * 1024, size - 320 * 1024, size - 576 * 1024]) {
      for (const k of [-21, -20, -19, -17, -4, -3, -1, 0, 1]) {
        const valid = '//# sourceMappingURL=';
        files[`window${boundary}_${k}.js`] = filler(boundary + k) + valid
          + 'y'.repeat(size - boundary - k - valid.length);
        const invalid = '//# sourceMappingURLZ';
        files[`windowDecoy${boundary}_${k}.js`] = '//# sourceMappingURL=early.map\n'
          + filler(boundary + k - 31) + invalid
          + 'y'.repeat(size - boundary - k - invalid.length);
      }
    }

    before(async () => {
      await fs.mkdir(dir, { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        await fs.writeFile(join(dir, name), content);
      }
    });

    after(() => fs.rm(dir, { recursive: true, force: true }));

    for (const driver of drivers) {
      describe(driver.name, () => {
        for (const name of Object.keys(files)) {
          it(name, async () => {
            const path = join(dir, name);
            expect(await driver.readSourceMappingUrl(path)).to.equal(
              parseSourceMappingUrl(await fs.readFile(path, 'utf8')),
            );
          });
        }

        it('returns inline data URIs', async () => {
          expect(await driver.readSourceMappingUrl(join(dir, 'bigInline.js'))).to.equal(
            bigInline,
          );
        });

        it('rejects for missing files', async () => {
          expect(await rejects(driver.readSourceMappingUrl(join(dir, 'does-not-exist.js')))).to
            .be.true;
        });
      });
    }

    it('gives the same results for concurrent async calls', async () => {
      const names = Object.keys(files);
      const concurrent = await Promise.all(names.map(n => readSourceMappingUrl(join(dir, n))));
      expect(concurrent).to.deep.equal(names.map(n => readSourceMappingUrlSync(join(dir, n))));
    });
  });

  describe('skimCompiledFile', () => {
    const dir = getTestDir();
    const files: Record<string, string> = {};
    const b64 = (v: unknown, enc: BufferEncoding = 'base64') =>
      Buffer.from(JSON.stringify(v)).toString(enc);
    const bigMap = (n: number) => ({
      version: 3,
      sourcesContent: [`"\\${'x'.repeat(n)}日本`],
      sources: ['a.ts', null, 'ü/日本.ts'],
      mappings: 'AAAA;'.repeat(n / 5),
      sourceRoot: 'root/',
    });

    files['none.js'] = 'code();\n';
    files['url.js'] = 'code();\n//# sourceMappingURL=url.js.map\n';
    files['empty.js'] = 'code();\n//# sourceMappingURL=';
    files['smallInline.js'] = '//# sourceMappingURL=data:application/json;base64,'
      + b64(bigMap(100));
    files['bigInline.js'] = 'code();\n//# sourceMappingURL=data:application/json;base64,'
      + b64(bigMap(200_000)) + '\n';
    for (let pad = 0; pad < 3; pad++) {
      files[`bigInlinePad${pad}.js`] = 'code();\n//# sourceMappingURL=data:application/json;'
        + 'charset=utf-8;base64,' + b64({ ...bigMap(100_001 + pad), x: 'y'.repeat(pad) })
        + '  \r\n';
    }
    files['bigInlineBase64Url.js'] = '//# sourceMappingURL=data:application/json;base64,'
      + b64(bigMap(100_000), 'base64url');
    files['bigInlineLeadingSpace.js'] = '//# sourceMappingURL= \t data:application/json;base64,'
      + b64(bigMap(100_000));
    files['bigInlineBlockComment.js'] = '/*# sourceMappingURL=data:application/json;base64,'
      + b64(bigMap(100_000)) + ' */';
    files['bigInlinePercent.js'] = '//# sourceMappingURL=data:application/json,'
      + encodeURIComponent(JSON.stringify(bigMap(100_000)));
    files['bigInlineIndex.js'] = '//# sourceMappingURL=data:application/json;base64,'
      + b64({
        sections: [
          { offset: { line: 0, column: 0 }, map: bigMap(100_000) },
          { offset: { line: 9, column: 0 }, url: 'other.map' },
        ],
      });
    files['bigInlineIndexOk.js'] = '//# sourceMappingURL=data:application/json;base64,'
      + b64({
        sections: [
          { offset: { line: 0, column: 0 }, map: bigMap(100_000) },
          { offset: { line: 9, column: 0 }, map: { sources: ['z.ts'] } },
        ],
      });
    files['bigInlineMalformed.js'] = '//# sourceMappingURL=data:application/json;base64,'
      + Buffer.from(JSON.stringify(bigMap(100_000)).slice(0, -1)).toString('base64');
    files['bigNonData.js'] = '//# sourceMappingURL=' + 'z'.repeat(100_000);

    before(async () => {
      await fs.mkdir(dir, { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        await fs.writeFile(join(dir, name), content);
      }
    });

    after(() => fs.rm(dir, { recursive: true, force: true }));

    for (const driver of drivers) {
      describe(driver.name, () => {
        for (const name of Object.keys(files)) {
          it(name, async () => {
            const path = join(dir, name);
            const url = parseSourceMappingUrl(await fs.readFile(path, 'utf8'));
            const actual = await driver.skimCompiledFile(path).then(
              value => ({ value }),
              () => 'throws',
            );

            if (url === undefined) {
              expect(actual).to.deep.equal({ value: undefined });
            } else if (!url.startsWith('data:')) {
              expect(actual).to.deep.equal({ value: { inline: false, url } });
            } else {
              const expected = settle(() => skimSourceMap(decodeDataUri(url)));
              if (expected === 'throws') {
                expect(actual).to.equal('throws');
              } else {
                const value = (actual as { value: SerializableCompiledFileSourceMap }).value;
                if (!value.inline) {
                  throw new Error('expected inline');
                }
                expect(value.skimmed).to.deep.equal(expected.value);
                if ('readUrl' in value) {
                  expect(await (value as CompiledFileSourceMap & { inline: true }).readUrl()).to
                    .equal(url);
                }
              }
            }
          });
        }

        it('rejects for missing files', async () => {
          expect(await rejects(driver.skimCompiledFile(join(dir, 'does-not-exist.js')))).to.be
            .true;
        });
      });
    }

    it('returns structured-cloneable results from the sync variant', () => {
      for (const name of ['url.js', 'bigInline.js', 'bigInlineIndex.js']) {
        const result = skimCompiledFileSync(join(dir, name));
        expect(structuredClone(result)).to.deep.equal(result);
      }
    });

    it('does not share buffers between sync results', () => {
      const first = skimCompiledFileSync(join(dir, 'bigInline.js'));
      const copy = structuredClone(first);
      for (const name of Object.keys(files)) {
        settle(() => skimCompiledFileSync(join(dir, name)));
      }
      expect(first).to.deep.equal(copy);
    });

    it('throws synchronously for missing files', () => {
      expect(() => skimCompiledFileSync(join(dir, 'does-not-exist.js'))).to.throw();
    });

    it('gives the same results for concurrent async calls', async () => {
      const names = Object.keys(files);
      const strip = (r: CompiledFileSourceMap | undefined) =>
        r?.inline ? { inline: true, skimmed: r.skimmed } : r;
      const concurrent = await Promise.all(
        names.map(n => skimCompiledFile(join(dir, n)).then(strip, () => 'throws')),
      );
      expect(concurrent).to.deep.equal(
        names.map(n => {
          const r = settle(() => skimCompiledFileSync(join(dir, n)));
          return r === 'throws' ? r : r.value;
        }),
      );
    });

    it('skims inline maps', async () => {
      expect(await skimCompiledFile(join(dir, 'bigInline.js'))).to.deep.include({
        inline: true,
        skimmed: { sourceRoot: 'root/', sources: ['a.ts', null, 'ü/日本.ts'] },
      });
      expect((await skimCompiledFile(join(dir, 'bigInlineIndex.js')))?.inline).to.be.true;
      expect(await skimCompiledFile(join(dir, 'bigInlineIndex.js'))).to.deep.include({
        skimmed: undefined,
      });
    });
  });

  describe('decodeDataUri', () => {
    const json = '{"sources":["日本.ts"]}';

    it('decodes base64', () => {
      const b64 = Buffer.from(json).toString('base64');
      expect(decodeDataUri(`data:application/json;base64,${b64}`).toString()).to.equal(json);
      expect(decodeDataUri(`data:application/json;charset=utf-8;base64,${b64}`).toString())
        .to.equal(json);
    });

    it('decodes percent-encoded', () => {
      expect(decodeDataUri(`data:application/json,${encodeURIComponent(json)}`).toString())
        .to.equal(json);
      expect(decodeDataUri(`data:application/json;charset=utf-8,${json}`).toString())
        .to.equal(json);
    });

    it('throws on non-data URIs', () => {
      expect(() => decodeDataUri('file:///foo.map')).to.throw();
      expect(() => decodeDataUri('data:nocomma')).to.throw();
    });
  });
});
