import {
  Injectable,
  Logger,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Buffer } from 'node:buffer';
import { PDFDocument } from 'pdf-lib';
import puppeteer, { Browser, LaunchOptions, Page, PDFOptions } from 'puppeteer';
import { addMarginTexts, normalizeMarginText } from './margin-text';
import {
  PageOptions,
  resolvePageOptions,
  resolveMargins,
} from './page-options';
import { pdfConcurrency, pdfQueueSize, pdfQueueTimeout } from '../http-config';

const PAGE_BREAK_REGEX = /<div class=["']page-break["']><\/div>/i;
const PAGE_BREAK_HTML = '<div class="page-break"></div>';

export interface HtmlToPdfOptions extends PageOptions {
  headerExcludedPages?: number[];
  footerExcludedPages?: number[];
  pageNumberStartPage?: number;
  leftMarginText?: string;
  rightMarginText?: string;
}

interface PageVariant {
  hideHeader: boolean;
  hideFooter: boolean;
  hideNumbers: boolean;
  pages: number[];
}

interface RenderWaiter {
  resolve: (release: () => void) => void;
  reject: (error: ServiceUnavailableException) => void;
  timer: NodeJS.Timeout;
  enqueuedAt: number;
}

@Injectable()
export class HtmlToPdfService implements OnModuleDestroy {
  private browser: Browser | null = null;
  private browserLaunch: Promise<Browser> | null = null;
  private activeRenders = 0;
  private readonly renderQueue: RenderWaiter[] = [];
  private renderDrain: Promise<void> | null = null;
  private resolveRenderDrain: (() => void) | null = null;
  private shuttingDown = false;
  private readonly maxRenders = pdfConcurrency();
  private readonly maxQueuedRenders = pdfQueueSize();
  private readonly renderQueueTimeoutMs = pdfQueueTimeout();
  private browserLaunchCount = 0;
  private readonly logger = new Logger(HtmlToPdfService.name);

  private reserveRenderSlot(): void {
    if (this.activeRenders === 0) {
      this.renderDrain = new Promise<void>((resolve) => {
        this.resolveRenderDrain = resolve;
      });
    }
    this.activeRenders++;
  }

  private renderLease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.renderQueue.shift();
      if (next && !this.shuttingDown) {
        clearTimeout(next.timer);
        this.logger.log(
          `Starting queued PDF render after ${Date.now() - next.enqueuedAt} ms; waiting: ${this.renderQueue.length}.`,
        );
        next.resolve(this.renderLease());
        return;
      }
      if (next) {
        clearTimeout(next.timer);
        next.reject(new ServiceUnavailableException('Servico PDF esta encerrando.'));
      }
      this.activeRenders--;
      if (this.activeRenders === 0) {
        this.resolveRenderDrain?.();
        this.resolveRenderDrain = null;
        this.renderDrain = null;
      }
    };
  }

  private acquireRenderSlot(): Promise<() => void> {
    if (this.shuttingDown) {
      return Promise.reject(
        new ServiceUnavailableException('Servico PDF esta encerrando.'),
      );
    }
    if (this.activeRenders < this.maxRenders) {
      this.reserveRenderSlot();
      return Promise.resolve(this.renderLease());
    }
    if (this.renderQueue.length >= this.maxQueuedRenders) {
      this.logger.warn('PDF render rejected: waiting queue is full.');
      return Promise.reject(
        new ServiceUnavailableException('Fila de PDFs cheia. Tente novamente em alguns segundos.'),
      );
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: RenderWaiter = {
        resolve,
        reject,
        enqueuedAt: Date.now(),
        timer: setTimeout(() => {
          const index = this.renderQueue.indexOf(waiter);
          if (index >= 0) this.renderQueue.splice(index, 1);
          this.logger.warn(
            `PDF render rejected after waiting ${this.renderQueueTimeoutMs} ms in queue.`,
          );
          reject(
            new ServiceUnavailableException('Tempo maximo de espera na fila de PDFs excedido.'),
          );
        }, this.renderQueueTimeoutMs),
      };
      this.renderQueue.push(waiter);
      this.logger.log(`PDF render queued; waiting: ${this.renderQueue.length}.`);
    });
  }

  private memoryUsageLog(): string {
    const usage = process.memoryUsage();
    const mib = (bytes: number) => Math.round((bytes / 1024 / 1024) * 10) / 10;
    return `memory RSS=${mib(usage.rss)} MiB, heap=${mib(usage.heapUsed)}/${mib(usage.heapTotal)} MiB, external=${mib(usage.external)} MiB`;
  }

  private async getBrowser(): Promise<Browser> {
    if (this.shuttingDown) {
      throw new ServiceUnavailableException('Servico PDF esta encerrando.');
    }
    if (this.browser?.connected) return this.browser;
    if (this.browser) {
      this.browser = null;
      this.logger.warn(
        'Cached Chromium was disconnected; a replacement will be started.',
      );
    }

    const launchOptions: LaunchOptions = {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    };
    if (!this.browserLaunch) {
      const isRestart = this.browserLaunchCount > 0;
      this.logger.log(isRestart ? 'Restarting Chromium.' : 'Starting Chromium.');
      const launch = puppeteer
        .launch(launchOptions)
        .then((browser) => {
          if (!browser.connected || this.shuttingDown) {
            void browser.close().catch(() => {
              this.logger.warn(
                'Failed to close Chromium after initialization was interrupted.',
              );
            });
            throw new Error('Chromium disconnected during initialization.');
          }
          this.browserLaunchCount++;
          this.browser = browser;
          browser.once('disconnected', () => {
            if (this.browser === browser) this.browser = null;
            if (!this.shuttingDown) {
              this.logger.warn(
                'Chromium disconnected unexpectedly; the next render will relaunch it.',
              );
            }
          });
          this.logger.log('Chromium initialized.');
          return browser;
        })
        .catch((error: unknown) => {
          this.logger.error('Chromium initialization failed.');
          throw error;
        })
        .finally(() => {
          if (this.browserLaunch === launch) this.browserLaunch = null;
        });
      this.browserLaunch = launch;
    }
    return this.browserLaunch;
  }

  private isBrowserDisconnectError(error: unknown, browser: Browser): boolean {
    if (!browser.connected) return true;
    const message = error instanceof Error ? error.message : '';
    return /(?:protocol error:\s*)?(?:connection closed|target closed)/i.test(
      message,
    );
  }

  private invalidateBrowser(browser: Browser): void {
    if (this.browser === browser) this.browser = null;
  }

  private async createPageWithRecovery(
    browser: Browser,
  ): Promise<{ browser: Browser; page: Page }> {
    try {
      return { browser, page: await browser.newPage() };
    } catch (error) {
      if (!this.isBrowserDisconnectError(error, browser)) {
        this.logger.error('Failed to create a Chromium page.');
        throw error;
      }

      this.invalidateBrowser(browser);
      this.logger.warn(
        'Chromium disconnected while creating a page; retrying once with a new browser.',
      );
      try {
        const replacement = await this.getBrowser();
        return { browser: replacement, page: await replacement.newPage() };
      } catch (retryError) {
        this.logger.error(
          'Failed to create a Chromium page after one recovery attempt.',
        );
        throw retryError;
      }
    }
  }

  repeatHeaderAfterPageBreaks(html: string): string {
    const match = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/i);
    if (!match) return html;
    const header = match[0];
    const parts = html.replace(header, '').split(PAGE_BREAK_REGEX);
    return parts.map((part) => header + part).join(PAGE_BREAK_HTML);
  }

  private normalizePages(pages?: number[]): Set<number> {
    return new Set(
      (pages ?? []).filter((page) => Number.isInteger(page) && page > 0),
    );
  }

  private prepareTemplate(template?: string): string {
    if (template === undefined) return '<div></div>';
    if (!template) return template;
    // Shared normalization: native flex items otherwise shrink to text width.
    return `<div data-h2p-template style="display:block;width:100%;box-sizing:border-box">${template}</div>`;
  }

  private async composeConditionalPages(
    page: Page,
    originalBytes: Uint8Array,
    printOptions: PDFOptions,
    options: HtmlToPdfOptions,
  ): Promise<Buffer> {
    const original = await PDFDocument.load(originalBytes);
    const excludedHeaders = this.normalizePages(options.headerExcludedPages);
    const excludedFooters = this.normalizePages(options.footerExcludedPages);
    const start =
      Number.isInteger(options.pageNumberStartPage) &&
      (options.pageNumberStartPage ?? 0) > 0
        ? options.pageNumberStartPage!
        : 1;
    const groups = new Map<string, PageVariant>();
    for (let number = 1; number <= original.getPageCount(); number++) {
      const hideHeader = excludedHeaders.has(number);
      const hideFooter = excludedFooters.has(number);
      const hideNumbers = number < start && !hideFooter;
      if (!hideHeader && !hideFooter && !hideNumbers) continue;
      const key = `${hideHeader}:${hideFooter}:${hideNumbers}`;
      const group = groups.get(key) ?? {
        hideHeader,
        hideFooter,
        hideNumbers,
        pages: [],
      };
      group.pages.push(number);
      groups.set(key, group);
    }
    if (!groups.size) return Buffer.from(originalBytes);

    const replacements = new Map<number, { pdf: PDFDocument; index: number }>();
    for (const group of groups.values()) {
      // Hidden semantic elements retain their exact CSS geometry and page breaks.
      const style = await page.addStyleTag({
        content: [
          group.hideHeader
            ? 'header, header * { visibility:hidden !important; }'
            : '',
          group.hideFooter
            ? 'footer, footer * { visibility:hidden !important; }'
            : '',
          group.hideNumbers
            ? 'footer .pageNumber, footer .totalPages { visibility:hidden !important; }'
            : '',
        ].join('\n'),
      });
      try {
        const hiddenNumbers =
          '<style>.pageNumber,.totalPages{visibility:hidden!important}</style>';
        const bytes = await page.pdf({
          ...printOptions,
          // Page selection happens after the SAME native full-document layout.
          pageRanges: group.pages.join(','),
          headerTemplate: group.hideHeader
            ? '<div></div>'
            : printOptions.headerTemplate,
          footerTemplate: group.hideFooter
            ? '<div></div>'
            : (group.hideNumbers ? hiddenNumbers : '') +
              (printOptions.footerTemplate ?? ''),
        });
        const variant = await PDFDocument.load(bytes);
        if (variant.getPageCount() !== group.pages.length) {
          throw new Error(
            'Conditional print changed the native physical page count',
          );
        }
        group.pages.forEach((number, index) =>
          replacements.set(number, { pdf: variant, index }),
        );
      } finally {
        try {
          await style.evaluate((element) => element.remove());
        } catch {
          this.logger.warn(
            'Failed to remove a temporary print style from the page.',
          );
        } finally {
          try {
            await style.dispose();
          } catch {
            this.logger.warn(
              'Failed to dispose a temporary print style handle.',
            );
          }
        }
      }
    }

    const result = await PDFDocument.create();
    for (let number = 1; number <= original.getPageCount(); number++) {
      const source = replacements.get(number) ?? {
        pdf: original,
        index: number - 1,
      };
      const [copied] = await result.copyPages(source.pdf, [source.index]);
      result.addPage(copied);
    }
    const title = original.getTitle();
    const author = original.getAuthor();
    const subject = original.getSubject();
    const creator = original.getCreator();
    if (title) result.setTitle(title);
    if (author) result.setAuthor(author);
    if (subject) result.setSubject(subject);
    if (creator) result.setCreator(creator);
    return Buffer.from(await result.save());
  }

  async htmlToPdf(
    html: string,
    headerHtml?: string,
    footerHtml?: string,
    options: HtmlToPdfOptions = {},
  ): Promise<Buffer> {
    if (this.shuttingDown) {
      throw new ServiceUnavailableException('Servico PDF esta encerrando.');
    }
    const release = await this.acquireRenderSlot();
    const startedAt = Date.now();
    this.logger.log(
      `PDF render started; active renders: ${this.activeRenders}/${this.maxRenders}; queued: ${this.renderQueue.length}.`,
    );
    try {
      const result = await this.renderPdf(
        html,
        headerHtml,
        footerHtml,
        options,
      );
      this.logger.log(
        `PDF render completed in ${Date.now() - startedAt} ms; ${this.memoryUsageLog()}.`,
      );
      return result;
    } catch (error) {
      this.logger.error(
        `PDF render failed after ${Date.now() - startedAt} ms: ${error instanceof Error ? error.message : String(error)}; ${this.memoryUsageLog()}.`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    } finally {
      release();
    }
  }

  private async renderPdf(
    html: string,
    headerHtml?: string,
    footerHtml?: string,
    options: HtmlToPdfOptions = {},
  ): Promise<Buffer> {
    const pageOptions = resolvePageOptions(options);
    const margin = resolveMargins(options.marginMm);
    const leftMarginText = normalizeMarginText(
      options.leftMarginText,
      'leftMarginText',
    );
    const rightMarginText = normalizeMarginText(
      options.rightMarginText,
      'rightMarginText',
    );
    let browser = await this.getBrowser();
    let page: Page | null = null;
    try {
      const created = await this.createPageWithRecovery(browser);
      browser = created.browser;
      page = created.page;
      // Never clone, wrap, resize or repaginate HTML based on conditional options.
      await page.setContent(this.repeatHeaderAfterPageBreaks(html), {
        waitUntil: 'networkidle0',
      });
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all(
          Array.from(document.images, (image) =>
            image.decode().catch(() => undefined),
          ),
        );
      });
      const printOptions: PDFOptions = {
        ...pageOptions,
        printBackground: true,
        displayHeaderFooter: !!headerHtml || !!footerHtml,
        headerTemplate: this.prepareTemplate(headerHtml),
        footerTemplate: this.prepareTemplate(footerHtml),
        margin,
      };
      const original = await page.pdf(printOptions);
      const conditional =
        options.headerExcludedPages?.length ||
        options.footerExcludedPages?.length ||
        options.pageNumberStartPage;
      const result = conditional
        ? await this.composeConditionalPages(
            page,
            original,
            printOptions,
            options,
          )
        : Buffer.from(original);
      return await addMarginTexts(result, leftMarginText, rightMarginText);
    } catch (error) {
      if (this.isBrowserDisconnectError(error, browser)) {
        this.invalidateBrowser(browser);
        this.logger.warn(
          'Chromium disconnected during PDF rendering; the failed render will not be replayed.',
        );
      }
      throw error;
    } finally {
      if (page) {
        try {
          await page.close();
        } catch {
          this.logger.warn('Failed to close a Chromium page after rendering.');
        }
      }
    }
  }

  async onModuleDestroy() {
    this.shuttingDown = true;
    for (const waiter of this.renderQueue.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new ServiceUnavailableException('Servico PDF esta encerrando.'));
    }
    const launch = this.browserLaunch;
    if (launch) {
      try {
        await launch;
      } catch {
        this.logger.warn('Chromium launch did not complete before shutdown.');
      }
    }
    await this.renderDrain;
    const browser = this.browser;
    this.browser = null;
    if (browser?.connected) {
      try {
        await browser.close();
      } catch {
        this.logger.warn('Failed to close Chromium during service shutdown.');
      }
    }
  }
}
