const test = require('node:test');
const assert = require('node:assert/strict');
const { inflateSync, crc32 } = require('node:zlib');
const { buildSync } = require('esbuild');
const script = buildSync({
  entryPoints: ['extension/webview/figure.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
}).outputFiles[0].text;
const figure = { exports: {} };
new Function('module', script)(figure);
const { plotCSV, pdfBytes, printPng } = figure.exports;

test('CSV preserves scientific values, empty segments and quoted labels, excluding hidden series', () => {
  const csv = plotCSV(
    [
      { name: '=A1,"x"', x: [0, null, 2], y: [-12.3456789123, null, 1], customdata: [1, null, 2] },
      { name: 'masked', visible: 'legendonly', x: [0], y: [1] },
    ],
    'k',
    'E (eV)',
  );
  assert.ok(csv.includes(`"'=A1,""x""",1,0,-12.3456789123,,,1,`));
  assert.ok(csv.includes(',2,,,,,,'));
  assert.ok(!csv.includes('masked'));
});

test('CSV heatmap uses z[y][x] with supplied axes', () => {
  const csv = plotCSV(
    [
      {
        x: [3, 4],
        y: [10, 11],
        z: [
          [1, 2],
          [3, 4],
        ],
      },
    ],
    'x',
    'y',
  );
  assert.ok(csv.includes(',3,3,11,3,'));
  assert.ok(csv.includes(',2,4,10,2,'));
});

test('PDF stores the print size, indexed streams, lossless RGB and independent alpha mask', async () => {
  const data = Uint8Array.from([0, 45, 255, 220, 63, 99, 23, 12]);
  const result = await pdfBytes({ width: 2, height: 1, data }, 85, 63.75, true);
  const bytes = Buffer.from(await result.arrayBuffer());
  const text = bytes.toString('latin1');
  assert.match(text, /MediaBox \[0 0 240\.9449 180\.7087\]/);
  assert.match(text, /SMask 6 0 R/);
  const start = Number(text.match(/startxref\n(\d+)/)[1]);
  assert.equal(text.slice(start, start + 4), 'xref');
  const offsets = [...text.matchAll(/^(\d{10}) 00000 n /gm)].map((m) => +m[1]);
  assert.equal(offsets.length, 6);
  offsets.forEach((n, i) => assert.equal(text.slice(n, n + 7), i + 1 + ' 0 obj'));
  const unpack = (n) => {
    const offset = text.indexOf('stream\n', offsets[n - 1]) + 7;
    return [...inflateSync(bytes.subarray(offset, text.indexOf('\nendstream', offset)))];
  };
  assert.deepEqual(unpack(5), [0, 45, 255, 63, 99, 23]);
  assert.deepEqual(unpack(6), [220, 12]);
});

test('PNG uses one physical size record at the requested DPI', async () => {
  const sample = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=',
    'base64',
  );
  const canvas = (data) => ({ toBlob: (resolve) => resolve(new Blob([data])) });
  const first = await printPng(canvas(sample), 300);
  const again = await printPng(canvas(first), 600);
  const png = Buffer.from(await again.arrayBuffer());
  assert.equal(png.length, sample.length + 21);
  assert.equal(png.toString('ascii', 37, 41), 'pHYs');
  assert.equal(png.readUInt32BE(41), 23622);
  assert.equal(png.readUInt32BE(45), 23622);
  assert.equal(png[49], 1);
  if (crc32) assert.equal(png.readUInt32BE(50), crc32(png.subarray(37, 50)));
  assert.deepEqual(png.subarray(54), sample.subarray(33));
});
