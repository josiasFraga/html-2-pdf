import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFPage, PDFRawStream, StandardFonts, decodePDFRawStream } from 'pdf-lib';
import puppeteer, { Browser, PDFOptions } from 'puppeteer';
import { HtmlToPdfOptions, HtmlToPdfService } from './html-to-pdf.service';

function operators(page: PDFPage): string {
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray
    ? contents.asArray().map((ref) => page.doc.context.lookup(ref))
    : [contents];
  return streams.map((stream) => {
    if (!(stream instanceof PDFRawStream)) throw new Error('Expected a native PDF content stream');
    return Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');
  }).join('\n');
}

function textRuns(page: PDFPage) {
  const fonts = page.node.Resources()!.lookup(PDFName.of('Font'), PDFDict);
  const maps = new Map<string, Map<number, string>>();
  for (const [name, ref] of fonts.entries()) {
    const font = page.doc.context.lookup(ref, PDFDict);
    const cmap = font.lookup(PDFName.of('ToUnicode'));
    if (!(cmap instanceof PDFRawStream)) throw new Error('Expected Chromium Unicode font mapping');
    const source = Buffer.from(decodePDFRawStream(cmap).decode()).toString('latin1');
    const chars = new Map<number, string>();
    for (const section of source.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const match of section[1].matchAll(/<([\dA-F]+)>\s*<([\dA-F]+)>/gi)) {
        chars.set(parseInt(match[1], 16), String.fromCharCode(parseInt(match[2], 16)));
      }
    }
    for (const section of source.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const match of section[1].matchAll(/<([\dA-F]+)>\s*<([\dA-F]+)>\s*<([\dA-F]+)>/gi)) {
        const first = parseInt(match[1], 16);
        const last = parseInt(match[2], 16);
        const unicode = parseInt(match[3], 16);
        for (let code = first; code <= last; code++) chars.set(code, String.fromCharCode(unicode + code - first));
      }
    }
    maps.set(name.toString(), chars);
  }
  return Array.from(operators(page).matchAll(/BT([\s\S]*?)ET/g), (block) => {
    const font = block[1].match(/(\/F\d+) ([\d.]+) Tf/);
    const matrix = block[1].match(/1 0 0 -1 ([-\d.]+) ([-\d.]+) Tm/);
    let text = '';
    for (const encoded of block[1].matchAll(/<([\dA-F]+)>/gi)) {
      for (let offset = 0; offset < encoded[1].length; offset += 4) {
        text += maps.get(font?.[1] ?? '')?.get(parseInt(encoded[1].slice(offset, offset + 4), 16)) ?? '?';
      }
    }
    return { text, fontSize: Number(font?.[2]), x: Number(matrix?.[1]), y: Number(matrix?.[2]) };
  });
}

// Chromium prints the document body in the first top-level graphics block,
// then native templates in a separate one. Compare all drawing operators,
// not just DOM measurements: this includes scaling, paths, images and text.
function bodyDrawing(page: PDFPage): string {
  const lines = operators(page).split('\n');
  let depth = 0;
  let started = false;
  const result: string[] = [];
  for (const line of lines) {
    result.push(line);
    if (line.trim() === 'q') { depth++; started = true; }
    if (line.trim() === 'Q') depth--;
    if (started && depth === 0) break;
  }
  return result.join('\n').replace(/\/(F|G|X|Im)\d+/g, '/$1_RESOURCE');
}

describe('Native PDF rendering compatibility', () => {
  let browser: Browser;
  const header = '<div style="font-size:11px;text-align:center">HEADER</div>';
  const footer = '<div style="font-size:10px;text-align:center">FOOTER <span class="pageNumber"></span>/<span class="totalPages"></span></div>';

  beforeAll(async () => {
    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  }, 30000);
  afterAll(async () => { await browser?.close(); });

  async function render(html: string, options: HtmlToPdfOptions = {}, templates = { header, footer }) {
    const service = new HtmlToPdfService();
    jest.spyOn(service as unknown as { getBrowser(): Promise<Browser> }, 'getBrowser').mockResolvedValue(browser);
    const page = await browser.newPage();
    const newPage = jest.spyOn(browser, 'newPage').mockResolvedValueOnce(page);
    const print = page.pdf.bind(page);
    const prints: PDFOptions[] = [];
    const markup: string[] = [];
    const printedBytes: Buffer[] = [];
    jest.spyOn(page, 'pdf').mockImplementation(async (printOptions) => {
      prints.push(printOptions ?? {});
      markup.push(await page.content());
      const bytes = await print(printOptions);
      printedBytes.push(Buffer.from(bytes));
      return bytes;
    });
    try {
      const bytes = await service.htmlToPdf(html, templates.header, templates.footer, options);
      return { bytes, pdf: await PDFDocument.load(bytes), prints, markup, printedBytes };
    } finally {
      newPage.mockRestore();
      if (!page.isClosed()) await page.close();
    }
  }

  it('keeps the legacy HTML preprocessing snapshot', () => {
    const html = readFileSync(join(__dirname, '__fixtures__', 'sample-report.html'), 'utf-8');
    expect(new HtmlToPdfService().repeatHeaderAfterPageBreaks(html)).toMatchSnapshot();
  });

  it('prints full A4 sheets without service margins or extra overflow pages when requested', async () => {
    const html = '<html><head><style>*{box-sizing:border-box}html,body{margin:0;padding:0}.sheet{width:210mm;height:297mm;background:#f00;overflow:hidden}.sheet:not(:last-child){break-after:page}</style></head><body><div class="sheet">FIRST</div><div class="sheet">SECOND</div></body></html>';
    const result = await render(html, { marginMm: 0 }, { header: '', footer: '' });
    expect(result.pdf.getPageCount()).toBe(2);
    expect(result.prints[0].margin).toEqual({ top: '0mm', bottom: '0mm', left: '0mm', right: '0mm' });
    const native = await browser.newPage();
    try {
      await native.setContent(html);
      const expected = await PDFDocument.load(await native.pdf({
        format: 'A4', printBackground: true,
        margin: { top: 0, bottom: 0, left: 0, right: 0 },
      }));
      for (let index = 0; index < 2; index++) {
        expect(bodyDrawing(result.pdf.getPage(index))).toBe(bodyDrawing(expected.getPage(index)));
        expect(Math.abs(result.pdf.getPage(index).getWidth() - 210 * 72 / 25.4)).toBeLessThan(1);
        expect(Math.abs(result.pdf.getPage(index).getHeight() - 297 * 72 / 25.4)).toBeLessThan(1);
      }
    } finally { await native.close(); }
  });

  it('renders controlled template preview sheets as exact A4 pages with third-page numbering', async () => {
    const page = (number: number, content: string) =>
      `<section class="page" aria-label="Pagina ${number}" style="width:210mm;height:297mm">${content}<span class="watermark">PREVIEW · SAMPLE DATA</span></section>`;
    const numberBlock = '<div class="block text" style="left:10mm;top:270mm;width:30mm;height:10mm;font-family:Arial;font-size:12pt;color:#000000;text-align:left">1</div>';
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page{size:A4 portrait;margin:0}
      *{box-sizing:border-box}
      html,body{margin:0;padding:0}
      body{font-family:Arial,sans-serif}
      .page{position:relative;overflow:hidden;page-break-after:always;break-after:page;background:#fff}
      .page:last-child{page-break-after:auto;break-after:auto}
      .block{position:absolute;overflow:hidden;white-space:pre-wrap;overflow-wrap:anywhere}
      .text{line-height:1.2}
      .photo{display:grid;place-items:center;border:1px dashed #64748b;background:#f1f5f9;color:#475569;font:10pt Arial,sans-serif;text-align:center}
      .qr{display:grid;place-items:center;border:2px dashed #334155;background:#f8fafc;color:#334155;font:8pt Arial,sans-serif;text-align:center}
    </style></head><body>
      ${page(1, '<div class="block text" style="left:10mm;top:10mm;width:100mm;height:20mm;font:14pt Arial;color:#000;text-align:left">&lt;script&gt;literal&lt;/script&gt;</div>')}
      ${page(2, '<div class="block photo" style="left:10mm;top:10mm;width:50mm;height:30mm">Espaco reservado para foto</div>')}
      ${page(3, `${numberBlock}<div class="block qr" style="left:10mm;top:100mm;width:25mm;height:25mm">QR da emissao<br>pre-visualizacao</div>`)}
    </body></html>`;
    const result = await render(html, { format: 'A4', orientation: 'portrait', marginMm: 0 }, { header: '', footer: '' });
    expect(result.pdf.getPageCount()).toBe(3);
    for (const pdfPage of result.pdf.getPages()) {
      expect(Math.abs(pdfPage.getWidth() - 210 * 72 / 25.4)).toBeLessThan(1);
      expect(Math.abs(pdfPage.getHeight() - 297 * 72 / 25.4)).toBeLessThan(1);
    }
    const text = result.pdf.getPages().map((pdfPage) => textRuns(pdfPage).map((run) => run.text).join(''));
    expect(text[0]).toContain('<script>literal</script>');
    expect(text[1]).toContain('Espaco reservado para foto');
    expect(text[2]).toContain('QR da emissao');
    expect(text[2]).toContain('1');
    expect(text.every((value) => value.includes('PREVIEW · SAMPLE DATA'))).toBe(true);
  }, 30000);

  it.each([
    { options: {}, width: 210, height: 297 },
    { options: { format: 'A4', orientation: 'landscape' }, width: 297, height: 210 },
    { options: { format: 'A3' }, width: 297, height: 420 },
    { options: { format: 'A3', orientation: 'landscape' }, width: 420, height: 297 },
    { options: { format: 'custom', width: '180mm', height: '250mm' }, width: 180, height: 250 },
    { options: { format: 'custom', width: '180mm', height: '250mm', orientation: 'landscape' }, width: 250, height: 180 },
  ] satisfies { options: HtmlToPdfOptions; width: number; height: number }[])(
    'renders physical page dimensions $width x $height mm with conditional pages and margin texts',
    async ({ options, width, height }) => {
      const html = '<style>.page-break{break-before:page}</style><p>BODY ONE</p><div class="page-break"></div><p>BODY TWO</p>';
      const result = await render(html, {
        ...options,
        headerExcludedPages: [2],
        leftMarginText: 'LEFT',
        rightMarginText: 'RIGHT',
      });
      expect(result.pdf.getPageCount()).toBe(2);
      expect(result.prints).toHaveLength(2);
      for (const page of result.pdf.getPages()) {
        expect(Math.abs(page.getWidth() - width * 72 / 25.4)).toBeLessThan(1);
        expect(Math.abs(page.getHeight() - height * 72 / 25.4)).toBeLessThan(1);
      }
      expect(result.prints[1]).toEqual({
        ...result.prints[0],
        pageRanges: '2',
        headerTemplate: '<div></div>',
      });
    },
    30000,
  );

  it('keeps native bytes unchanged for missing or whitespace-only margin texts', async () => {
    for (const options of [{}, { leftMarginText: ' \n ', rightMarginText: '\t' }]) {
      const result = await render('<p>BODY</p>', options);
      expect(result.bytes.equals(result.printedBytes[0])).toBe(true);
      expect(result.prints).toHaveLength(1);
    }
  }, 30000);

  it.each([false, true])('adds both sides after pagination without altering any native drawing, conditional=%s', async (conditional) => {
    const html = readFileSync(join(__dirname, '__fixtures__', 'cautelar-layout.html'), 'utf-8')
      .replace('</body>', '<a href="https://example.com/report">LINK</a>' +
        Array.from({ length: 100 }, (_, i) => `<p>OVERFLOW ${i}</p>`).join('') +
        '<div class="page-break"></div><div class="page-break"></div></body>');
    const options: HtmlToPdfOptions = conditional
      ? { headerExcludedPages: [1], footerExcludedPages: [2], pageNumberStartPage: 3 }
      : {};
    const baseline = await render(html, options);
    const left = 'CHASSI: 9BW12345678901234 | PLACA: ABC1D23';
    const right = 'APROVADO COM OBSERVAÇÕES';
    const result = await render(html, { ...options, leftMarginText: left, rightMarginText: right });
    expect(result.pdf.getPageCount()).toBeGreaterThan(3);
    expect(result.pdf.getPageCount()).toBe(baseline.pdf.getPageCount());
    expect(result.prints).toEqual(baseline.prints);
    expect(result.markup).toEqual(baseline.markup);
    const font = await result.pdf.embedFont(StandardFonts.Helvetica);
    const ascent = font.heightAtSize(9, { descender: false });
    const descent = font.heightAtSize(9) - ascent;
    result.pdf.getPages().forEach((page, index) => {
      const original = baseline.pdf.getPage(index);
      expect(page.getSize()).toEqual(original.getSize());
      // pdf-lib appends a separate stream; all original drawing operators stay intact.
      const drawing = operators(page);
      expect(drawing).toContain(operators(original));
      for (const text of [left, right]) {
        const encoded = `<${Buffer.from(text, 'latin1').toString('hex').toUpperCase()}> Tj`;
        expect(drawing.split(encoded)).toHaveLength(2);
      }
      const overlays = Array.from(drawing.matchAll(/BT([\s\S]*?)ET/g))
        .filter((block) => block[1].includes('/Helvetica-'));
      expect(overlays).toHaveLength(2);
      overlays.forEach((block, side) => {
        const matrix = block[1].match(/([-\d.e]+) ([-\d.e]+) ([-\d.e]+) ([-\d.e]+) ([-\d.e]+) ([-\d.e]+) Tm/);
        expect(matrix).not.toBeNull();
        const [a, b, c, d, x, y] = matrix!.slice(1).map(Number);
        expect(a).toBeCloseTo(0);
        expect(b).toBeCloseTo(side === 0 ? 1 : -1);
        expect(c).toBeCloseTo(side === 0 ? -1 : 1);
        expect(d).toBeCloseTo(0);
        const baselineOffset = side === 0 ? x : page.getWidth() - x;
        expect(baselineOffset - (ascent - descent) / 2).toBeCloseTo(5 * 72 / 25.4);
        expect(baselineOffset - ascent).toBeGreaterThan(10);
        expect(y).toBeGreaterThan(12);
        expect(y).toBeLessThan(page.getHeight() - 12);
        expect(block[1]).toMatch(/ 9 Tf/);
      });
      expect(page.node.Annots()?.size() ?? 0).toBe(original.node.Annots()?.size() ?? 0);
    });
    expect(baseline.pdf.getPages().some((page) => (page.node.Annots()?.size() ?? 0) > 0)).toBe(true);
  }, 30000);

  it.each(['', '<!doctype html>'])('preserves the actual plate/body drawing with doctype=%s', async (doctype) => {
    const html = doctype + readFileSync(join(__dirname, '__fixtures__', 'cautelar-layout.html'), 'utf-8');
    const legacy = await render(html);
    const conditional = await render(html, { headerExcludedPages: [1], footerExcludedPages: [1], pageNumberStartPage: 2 });
    expect(conditional.pdf.getPageCount()).toBe(legacy.pdf.getPageCount());
    expect(conditional.markup[0]).toBe(legacy.markup[0]);
    expect(conditional.prints[0]).toEqual(legacy.prints[0]);
    legacy.pdf.getPages().forEach((original, index) => {
      const actual = conditional.pdf.getPage(index);
      expect(actual.getSize()).toEqual(original.getSize());
      expect(bodyDrawing(actual)).toBe(bodyDrawing(original));
      const bodyText = (page: PDFPage) => textRuns(page).filter((run) =>
        !run.text.includes('HEADER') && !run.text.includes('FOOTER') && run.y > 50 && run.y < 1000,
      );
      expect(bodyText(actual)).toEqual(bodyText(original));
    });
    const firstText = textRuns(conditional.pdf.getPage(0)).map((run) => run.text).join('');
    expect(firstText).not.toContain('HEADER');
    expect(firstText).not.toContain('FOOTER');
  }, 30000);

  it('uses physical page counters, independent header/footer exclusions and blank pages', async () => {
    const html = '<html><head><style>@page{margin:20px}.page-break{break-before:page}</style></head><body><p>ONE</p><div class="page-break"></div><p>TWO</p><div class="page-break"></div><div class="page-break"></div></body></html>';
    const legacy = await render(html);
    const result = await render(html, { headerExcludedPages: [1], footerExcludedPages: [2], pageNumberStartPage: 3 });
    expect(result.pdf.getPageCount()).toBe(4);
    const all = result.pdf.getPages().map((page) => textRuns(page).map((run) => run.text).join(''));
    expect(all[0]).not.toContain('HEADER');
    expect(all[0]).toContain('FOOTER /');
    expect(all[1]).toContain('HEADER');
    expect(all[1]).not.toContain('FOOTER');
    expect(all[2]).toContain('FOOTER 3/4');
    expect(all[3]).toContain('FOOTER 4/4');
    result.pdf.getPages().slice(2).forEach((page, index) => {
      expect(textRuns(page)).toEqual(textRuns(legacy.pdf.getPage(index + 2)));
      const runs = textRuns(page);
      expect(runs.find((run) => run.text.includes('HEADER'))!.y).toBeLessThan(50);
      expect(runs.find((run) => run.text.includes('FOOTER'))!.y).toBeGreaterThan(1000);
    });
  }, 30000);

  it('groups nonconsecutive exclusions without resetting the native page number', async () => {
    const html = '<style>.page-break{break-before:page}</style>' + Array.from({ length: 5 }, (_, index) =>
      `${index ? '<div class="page-break"></div>' : ''}<p>BODY ${index + 1}</p>`,
    ).join('');
    const result = await render(html, { headerExcludedPages: [2, 4] });
    expect(result.prints).toHaveLength(2);
    expect(result.prints[1].pageRanges).toBe('2,4');
    result.pdf.getPages().forEach((page, index) => {
      const text = textRuns(page).map((run) => run.text).join('');
      expect(text).toContain(`BODY ${index + 1}`);
      expect(text).toContain(`FOOTER ${index + 1}/5`);
      if ([1, 3].includes(index)) expect(text).not.toContain('HEADER');
      else expect(text).toContain('HEADER');
    });
  }, 30000);

  it('keeps automatic overflow pagination and body drawing unchanged', async () => {
    const html = '<style>@page{margin:20px}body{margin:20px;padding:20px}p{margin:0;height:24px}</style>' +
      Array.from({ length: 100 }, (_, i) => `<p>ROW ${i}</p>`).join('');
    const legacy = await render(html);
    const result = await render(html, { headerExcludedPages: [1], footerExcludedPages: [1], pageNumberStartPage: 2 });
    expect(result.pdf.getPageCount()).toBeGreaterThan(1);
    expect(result.pdf.getPageCount()).toBe(legacy.pdf.getPageCount());
    result.pdf.getPages().forEach((page, index) => {
      expect(bodyDrawing(page)).toBe(bodyDrawing(legacy.pdf.getPage(index)));
    });
    const text = result.pdf.getPages().flatMap(textRuns).map((run) => run.text).join(' ');
    for (let i = 0; i < 100; i++) expect(text).toContain(`ROW ${i}`);
  }, 30000);

  it.each(['left', 'center', 'right'])('preserves inline footer alignment %s in both modes', async (alignment) => {
    const templates = { header, footer: `<div style="font-size:10px;text-align:${alignment}">FOOTER</div>` };
    const html = '<style>.page-break{break-before:page}</style><p>BODY</p><div class="page-break"></div><p>BODY TWO</p>';
    const legacy = await render(html, {}, templates);
    const result = await render(html, { headerExcludedPages: [2] }, templates);
    const footerRuns = (page: PDFPage) => textRuns(page).filter((run) => run.text.includes('FOOTER'));
    expect(footerRuns(result.pdf.getPage(1))).toEqual(footerRuns(legacy.pdf.getPage(1)));
    expect(footerRuns(result.pdf.getPage(1))[0].fontSize).toBe(10);
  }, 30000);

  it('does not reprint for empty lists, out-of-range exclusions or start page 1', async () => {
    const result = await render('<p>BODY</p>', { headerExcludedPages: [999], footerExcludedPages: [], pageNumberStartPage: 1 });
    expect(result.prints).toHaveLength(1);
    expect(textRuns(result.pdf.getPage(0)).map((run) => run.text).join('')).toContain('FOOTER 1/1');
  }, 30000);

  it('hides embedded semantic headers without reflowing their reserved space', async () => {
    const html = '<style>.page-break{break-before:page}</style><header style="height:80px">INLINE HEADER</header><p>BODY</p><div class="page-break"></div><p>BODY TWO</p>';
    const templates = { header: '', footer: '' };
    const legacy = await render(html, {}, templates);
    const result = await render(html, { headerExcludedPages: [1] }, templates);
    const runs = textRuns(result.pdf.getPage(0));
    expect(runs.map((run) => run.text).join('')).not.toContain('INLINE HEADER');
    expect(runs.find((run) => run.text === 'BODY')).toEqual(textRuns(legacy.pdf.getPage(0)).find((run) => run.text === 'BODY'));
  }, 30000);

  it('hides embedded footer descendants and keeps adjacent content and external links', async () => {
    const html = '<html><head><style>@page{margin:20px}</style></head><body><footer style="height:60px"><span style="visibility:visible">INLINE FOOTER</span></footer><p>BODY AFTER FOOTER</p><a href="https://example.com/report">REPORT LINK</a></body></html>';
    const templates = { header: '', footer: '' };
    const legacy = await render(html, {}, templates);
    const result = await render(html, { footerExcludedPages: [1] }, templates);
    const runs = textRuns(result.pdf.getPage(0));
    expect(runs.map((run) => run.text).join('')).not.toContain('INLINE FOOTER');
    expect(runs.find((run) => run.text === 'BODY AFTER FOOTER')).toEqual(
      textRuns(legacy.pdf.getPage(0)).find((run) => run.text === 'BODY AFTER FOOTER'),
    );
    expect(result.pdf.getPage(0).node.Annots()?.size()).toBe(legacy.pdf.getPage(0).node.Annots()?.size());
    expect(result.pdf.getPage(0).node.Annots()?.size()).toBeGreaterThan(0);
  }, 30000);
});