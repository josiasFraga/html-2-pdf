import { Test, TestingModule } from '@nestjs/testing';
import { beforeEach, describe, expect, it } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import puppeteer, { Browser, Page } from 'puppeteer';
import { CreatePdfDto } from './dto/create-pdf.dto';
import { HtmlToPdfService } from './html-to-pdf.service';

function createPage(): Page {
  return {
    setContent: jest.fn(() => Promise.resolve()),
    evaluate: jest.fn(() => Promise.resolve()),
    pdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-1.7\n')),
    close: jest.fn(() => Promise.resolve()),
  } as unknown as Page;
}

function createBrowser(pages: Page[] = [createPage()]) {
  const events = new EventEmitter();
  let connected = true;
  const browser = Object.assign(events, {
    newPage: jest.fn(() => {
      const page = pages.shift();
      if (!page) return Promise.reject(new Error('No fake page configured.'));
      return Promise.resolve(page);
    }),
    close: jest.fn(() => {
      connected = false;
      events.emit('disconnected');
      return Promise.resolve();
    }),
  });
  Object.defineProperty(browser, 'connected', { get: () => connected });
  return {
    browser: browser as unknown as Browser,
    disconnect: () => {
      connected = false;
      events.emit('disconnected');
    },
  };
}

describe('HtmlToPdfService', () => {
  let service: HtmlToPdfService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [HtmlToPdfService],
    }).compile();

    service = module.get<HtmlToPdfService>(HtmlToPdfService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('generates a PDF and closes the page', async () => {
    const page = createPage();
    const chromium = createBrowser([page]);
    const newPage = jest.spyOn(chromium.browser, 'newPage');
    const closePage = jest.spyOn(page, 'close');
    const launch = jest
      .spyOn(puppeteer, 'launch')
      .mockResolvedValue(chromium.browser);

    await expect(service.htmlToPdf('<p>PDF</p>')).resolves.toEqual(
      Buffer.from('%PDF-1.7\n'),
    );

    expect(launch).toHaveBeenCalledTimes(1);
    expect(newPage).toHaveBeenCalledTimes(1);
    expect(closePage).toHaveBeenCalledTimes(1);
    launch.mockRestore();
  });

  it('serializes simultaneous renders and rejects requests beyond the bounded waiting queue', async () => {
    let active = 0;
    let maximumActive = 0;
    const releases: Array<() => void> = [];
    const started: Array<() => void> = [];
    const startSignals = Array.from({ length: 6 }, () => new Promise<void>((resolve) => started.push(resolve)));
    jest.spyOn(
      service as unknown as { renderPdf(): Promise<Buffer> },
      'renderPdf',
    ).mockImplementation(async () => {
      const index = releases.length;
      active++;
      maximumActive = Math.max(maximumActive, active);
      started[index]();
      await new Promise<void>((resolve) => releases.push(resolve));
      active--;
      return Buffer.from('%PDF-1.7\n');
    });

    const renders = [service.htmlToPdf('0')];
    await startSignals[0];
    for (let index = 1; index < 6; index++) renders.push(service.htmlToPdf(String(index)));
    await expect(service.htmlToPdf('overflow')).rejects.toThrow('Fila de PDFs cheia');

    for (let index = 0; index < 6; index++) {
      releases[index]();
      if (index < 5) await startSignals[index + 1];
    }
    await Promise.all(renders);
    expect(maximumActive).toBe(1);
    expect(releases).toHaveLength(6);
  });

  it('rejects a queued render after its configured maximum wait', async () => {
    const originalTimeout = process.env.PDF_QUEUE_TIMEOUT_MS;
    process.env.PDF_QUEUE_TIMEOUT_MS = '1000';
    jest.useFakeTimers();
    const timedService = new HtmlToPdfService();
    let releaseActive!: () => void;
    let activeStarted!: () => void;
    const ready = new Promise<void>((resolve) => { activeStarted = resolve; });
    jest.spyOn(
      timedService as unknown as { renderPdf(): Promise<Buffer> },
      'renderPdf',
    ).mockImplementationOnce(async () => {
      activeStarted();
      await new Promise<void>((resolve) => { releaseActive = resolve; });
      return Buffer.from('%PDF-1.7\n');
    });
    try {
      const active = timedService.htmlToPdf('active');
      await ready;
      const queued = timedService.htmlToPdf('queued');
      const rejected = expect(queued).rejects.toThrow('Tempo maximo de espera');
      await jest.advanceTimersByTimeAsync(1000);
      await rejected;
      releaseActive();
      await active;
    } finally {
      jest.useRealTimers();
      if (originalTimeout === undefined) delete process.env.PDF_QUEUE_TIMEOUT_MS;
      else process.env.PDF_QUEUE_TIMEOUT_MS = originalTimeout;
    }
  });

  it('replaces a browser disconnected before the next request', async () => {
    const first = createBrowser([createPage()]);
    const replacement = createBrowser([createPage()]);
    const firstNewPage = jest.spyOn(first.browser, 'newPage');
    const replacementNewPage = jest.spyOn(replacement.browser, 'newPage');
    const launch = jest
      .spyOn(puppeteer, 'launch')
      .mockResolvedValueOnce(first.browser)
      .mockResolvedValueOnce(replacement.browser);

    await service.htmlToPdf('<p>first</p>');
    first.disconnect();
    await expect(service.htmlToPdf('<p>second</p>')).resolves.toBeInstanceOf(
      Buffer,
    );

    expect(launch).toHaveBeenCalledTimes(2);
    expect(firstNewPage).toHaveBeenCalledTimes(1);
    expect(replacementNewPage).toHaveBeenCalledTimes(1);
    launch.mockRestore();
  });

  it('retries newPage once when the browser disconnects during page creation', async () => {
    const broken = createBrowser([]);
    const brokenNewPage = jest.spyOn(broken.browser, 'newPage');
    brokenNewPage.mockImplementationOnce(() => {
      broken.disconnect();
      return Promise.reject(new Error('Protocol error: Connection closed.'));
    });
    const replacement = createBrowser([createPage()]);
    const replacementNewPage = jest.spyOn(replacement.browser, 'newPage');
    const launch = jest
      .spyOn(puppeteer, 'launch')
      .mockResolvedValueOnce(broken.browser)
      .mockResolvedValueOnce(replacement.browser);

    await expect(service.htmlToPdf('<p>retry</p>')).resolves.toBeInstanceOf(
      Buffer,
    );

    expect(launch).toHaveBeenCalledTimes(2);
    expect(brokenNewPage).toHaveBeenCalledTimes(1);
    expect(replacementNewPage).toHaveBeenCalledTimes(1);
    launch.mockRestore();
  });

  it('does not retry page creation more than once', async () => {
    const broken = createBrowser([]);
    const brokenNewPage = jest.spyOn(broken.browser, 'newPage');
    brokenNewPage.mockRejectedValue(
      new Error('Protocol error: Connection closed.'),
    );
    const replacement = createBrowser([]);
    const replacementNewPage = jest.spyOn(replacement.browser, 'newPage');
    replacementNewPage.mockRejectedValue(
      new Error('Protocol error: Connection closed.'),
    );
    const launch = jest
      .spyOn(puppeteer, 'launch')
      .mockResolvedValueOnce(broken.browser)
      .mockResolvedValueOnce(replacement.browser);

    await expect(service.htmlToPdf('<p>fails</p>')).rejects.toThrow(
      'Protocol error: Connection closed.',
    );

    expect(launch).toHaveBeenCalledTimes(2);
    expect(brokenNewPage).toHaveBeenCalledTimes(1);
    expect(replacementNewPage).toHaveBeenCalledTimes(1);
    launch.mockRestore();
  });

  it('allows another render after a Chromium launch failure', async () => {
    const chromium = createBrowser([createPage()]);
    const newPage = jest.spyOn(chromium.browser, 'newPage');
    const launch = jest
      .spyOn(puppeteer, 'launch')
      .mockRejectedValueOnce(new Error('launch failed'))
      .mockResolvedValueOnce(chromium.browser);

    await expect(service.htmlToPdf('<p>first</p>')).rejects.toThrow(
      'launch failed',
    );
    await expect(service.htmlToPdf('<p>second</p>')).resolves.toBeInstanceOf(
      Buffer,
    );

    expect(launch).toHaveBeenCalledTimes(2);
    expect(newPage).toHaveBeenCalledTimes(1);
    launch.mockRestore();
  });

  it('preserves a PDF error when page cleanup also fails and continues serving requests', async () => {
    const pageWithPdfError = createPage();
    const pdfError = new Error('PDF generation failed');
    const pdf = jest.spyOn(pageWithPdfError, 'pdf');
    pdf.mockRejectedValueOnce(pdfError);
    const closePage = jest.spyOn(pageWithPdfError, 'close');
    closePage.mockRejectedValueOnce(new Error('page close failed'));
    const nextPage = createPage();
    const closeNextPage = jest.spyOn(nextPage, 'close');
    const chromium = createBrowser([pageWithPdfError, nextPage]);
    const newPage = jest.spyOn(chromium.browser, 'newPage');
    const launch = jest
      .spyOn(puppeteer, 'launch')
      .mockResolvedValue(chromium.browser);

    await expect(service.htmlToPdf('<p>failure</p>')).rejects.toBe(pdfError);
    await expect(service.htmlToPdf('<p>recovered</p>')).resolves.toBeInstanceOf(
      Buffer,
    );

    expect(closePage).toHaveBeenCalledTimes(1);
    expect(closeNextPage).toHaveBeenCalledTimes(1);
    expect(newPage).toHaveBeenCalledTimes(2);
    launch.mockRestore();
  });

  it('invalidates a browser disconnected during PDF generation for the next request', async () => {
    const page = createPage();
    const pdf = jest.spyOn(page, 'pdf');
    pdf.mockImplementationOnce(() => {
      first.disconnect();
      return Promise.reject(new Error('Protocol error: Connection closed.'));
    });
    const first = createBrowser([page]);
    const closePage = jest.spyOn(page, 'close');
    const replacement = createBrowser([createPage()]);
    const launch = jest
      .spyOn(puppeteer, 'launch')
      .mockResolvedValueOnce(first.browser)
      .mockResolvedValueOnce(replacement.browser);

    await expect(service.htmlToPdf('<p>failed render</p>')).rejects.toThrow(
      'Protocol error',
    );
    await expect(
      service.htmlToPdf('<p>next render</p>'),
    ).resolves.toBeInstanceOf(Buffer);

    expect(launch).toHaveBeenCalledTimes(2);
    expect(closePage).toHaveBeenCalledTimes(1);
    launch.mockRestore();
  });

  it.each([
    { format: 'A5' },
    { orientation: 'horizontal' },
    { format: 'custom', width: '0mm', height: '250mm' },
    { format: 'custom', width: '180mm' },
    { width: '180mm', height: '250mm' },
  ])(
    'rejects invalid page settings before launching Chromium: %j',
    async (options) => {
      const launch = jest.spyOn(puppeteer, 'launch');
      try {
        await expect(
          service.htmlToPdf(
            '<p>BODY</p>',
            undefined,
            undefined,
            Object.assign(new CreatePdfDto(), options),
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(launch).not.toHaveBeenCalled();
      } finally {
        launch.mockRestore();
      }
    },
  );

  it('rejects invalid margin parameters before launching Chromium', async () => {
    const getBrowser = jest.spyOn(
      service as unknown as {
        getBrowser(): Promise<unknown>;
      },
      'getBrowser',
    );
    await expect(
      service.htmlToPdf('<p>BODY</p>', undefined, undefined, {
        leftMarginText: 123 as unknown as string,
      }),
    ).rejects.toThrow('leftMarginText deve ser uma string');
    expect(getBrowser).not.toHaveBeenCalled();
  });

  it('repeats html header after page breaks in legacy mode', () => {
    const html =
      '<header><div>Header</div></header><main>A</main><div class="page-break"></div><main>B</main>';

    const result = service.repeatHeaderAfterPageBreaks(html);

    expect(result).toContain(
      '<header><div>Header</div></header><main>A</main>',
    );
    expect(result).toContain(
      '<div class="page-break"></div><header><div>Header</div></header><main>B</main>',
    );
  });

  it('does not alter CSS, flexbox, document mode or section headers', () => {
    const html =
      '<html><head><style>@page{margin:20px}.row{display:flex}</style></head><body style="margin:20px;padding:20px"><section id="header"><h1>Report</h1></section><div class="row">Content</div></body></html>';
    expect(service.repeatHeaderAfterPageBreaks(html)).toBe(html);
  });
});
