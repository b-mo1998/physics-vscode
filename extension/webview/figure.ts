// Plot coordinates are exported in the selected axis reference (e.g. E − EF).
export function plotCSV(traces: any[], xLabel: string, yLabel: string) {
  const cell = (v: unknown) => {
    if (v == null) return '';
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
    const text = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return '"' + (/^[\s]*[=+\-@]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"';
  };
  const lines: string[] = [];
  let length = 0;
  const row = (columns: any[]) => {
    const s = columns.map(cell).join(',') + '\r\n';
    if ((length += s.length) > 64 * 1024 ** 2) throw Error('CSV exceeds 64 MiB. Export a smaller selection.');
    lines.push(s);
  };
  row(['Series', 'Index (1-based)', xLabel || 'x', yLabel || 'y', 'z', 'Marker value', 'Custom data', 'Text']);
  traces.forEach((t, k) => {
    if (t.visible === false || t.visible === 'legendonly') return;
    const name = t.name || 'Series ' + (k + 1);
    if (Array.isArray(t.z?.[0])) {
      t.z.forEach((line: any[], j: number) =>
        line.forEach((v, i) =>
          row([name, j * line.length + i + 1, t.x?.[i] ?? i, t.y?.[j] ?? j, v, null, null, null]),
        ),
      );
    } else {
      for (let i = 0; i < Math.max(t.x?.length || 0, t.y?.length || 0); i++) {
        const at = (v: any) => (typeof v === 'object' ? v?.[i] : undefined);
        row([
          name,
          i + 1,
          t.x ? t.x[i] : i,
          t.y?.[i],
          t.z?.[i],
          at(t.marker?.color),
          at(t.customdata),
          typeof t.text === 'string' ? t.text : at(t.text),
        ]);
      }
    }
  });
  return '\uFEFF' + lines.join('');
}

export async function toBase64(blob: Blob) {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(blob);
  });
}

// Embed a lossless RGB image and optional soft mask at physical print dimensions.
// Using byte offsets in the xref table keeps binary streams independent of encoding.
export async function pdfBytes(pixels: ImageData, wMm: number, hMm: number, transparent: boolean) {
  const { width, height, data } = pixels;
  const rgb = new Uint8Array(width * height * 3),
    alpha = transparent ? new Uint8Array(width * height) : null;
  for (let i = 0, j = 0; i < data.length; i += 4) {
    rgb[j++] = data[i];
    rgb[j++] = data[i + 1];
    rgb[j++] = data[i + 2];
    if (alpha) alpha[i / 4] = data[i + 3];
  }
  const w = ((wMm * 72) / 25.4).toFixed(4),
    h = ((hMm * 72) / 25.4).toFixed(4);
  const parts: BlobPart[] = [],
    offsets: number[] = [];
  let bytes = 0;
  const append = (piece: string | Uint8Array<ArrayBuffer>) => {
    parts.push(piece);
    bytes += typeof piece === 'string' ? piece.length : piece.byteLength;
  };
  const begin = (id: number) => {
    offsets.push(bytes);
    append(id + ' 0 obj\n');
  };
  append('%PDF-1.4\n');
  append(new Uint8Array([37, 225, 228, 229, 231, 10]));
  begin(1);
  append('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  begin(2);
  append('<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  begin(3);
  append(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Image 5 0 R >> >> /Contents 4 0 R >>\nendobj\n`,
  );
  const paint = `q ${w} 0 0 ${h} 0 0 cm /Image Do Q\n`;
  begin(4);
  append(`<< /Length ${paint.length} >>\nstream\n${paint}endstream\nendobj\n`);
  async function image(id: number, channel: Uint8Array<ArrayBuffer>) {
    const stream = new Blob([channel]).stream().pipeThrough(new CompressionStream('deflate'));
    const encoded = new Uint8Array(await new Response(stream).arrayBuffer());
    begin(id);
    append(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${id === 5 ? 'DeviceRGB' : 'DeviceGray'} /BitsPerComponent 8 /Filter /FlateDecode /Length ${encoded.length}${id === 5 && alpha ? ' /SMask 6 0 R' : ''} >>\nstream\n`,
    );
    append(encoded);
    append('\nendstream\nendobj\n');
  }
  await image(5, rgb);
  if (alpha) await image(6, alpha);
  const start = bytes;
  append(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  offsets.forEach((n) => append(String(n).padStart(10, '0') + ' 00000 n \n'));
  append(`trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}

export async function rasterize(svg: string, width: number, height: number) {
  const image = new Image();
  image.src = svg;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw Error('The browser could not create an image. Try 300 dpi.');
  context.drawImage(image, 0, 0, width, height);
  return { canvas, context };
}

// Record physical pixel spacing as PNG pHYs so print software honors the DPI.
export async function printPng(canvas: HTMLCanvasElement, dpi: number) {
  const png = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(Error('Image too large. Try 300 dpi.'))),
      'image/png',
    ),
  );
  const bytes = new Uint8Array(await png.arrayBuffer());
  const chunk = new Uint8Array(21),
    v = new DataView(chunk.buffer),
    ppm = Math.round(dpi / 0.0254);
  v.setUint32(0, 9);
  v.setUint32(4, 0x70485973);
  v.setUint32(8, ppm);
  v.setUint32(12, ppm);
  chunk[16] = 1;
  let crc = -1;
  for (const b of chunk.slice(4, 17)) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  v.setUint32(17, ~crc);
  const parts: BlobPart[] = [bytes.subarray(0, 33), chunk],
    src = new DataView(bytes.buffer);
  for (let i = 33; i < bytes.length; ) {
    const next = i + 12 + src.getUint32(i);
    if (src.getUint32(i + 4) !== 0x70485973) parts.push(bytes.subarray(i, next));
    i = next;
  }
  return new Blob(parts, { type: 'image/png' });
}
