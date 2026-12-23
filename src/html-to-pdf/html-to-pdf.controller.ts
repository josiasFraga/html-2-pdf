// src/html-to-pdf/pdf.controller.ts
import { Controller, Post, Body, Res } from '@nestjs/common';
import { Response } from 'express';
import { CreatePdfDto } from './dto/create-pdf.dto';
import { HtmlToPdfService } from './html-to-pdf.service';
import { StreamableFile } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConsumes,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiInternalServerErrorResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnsupportedMediaTypeResponse,
  getSchemaPath,
} from '@nestjs/swagger';
import { PdfErrorDto } from './dto/pdf-error.dto';

@ApiTags('PDF')
@ApiExtraModels(CreatePdfDto)
@Controller('html-to-pdf')
export class HtmlToPdfController {
  constructor(private readonly pdfService: HtmlToPdfService) {}

  @Post()
  @ApiOperation({
    summary: 'Gerar e baixar um PDF a partir de HTML',
    description:
      'Recebe JSON sem compressao e retorna um arquivo PDF binario (HTTP 201). ' +
      'O formato padrao e A4 vertical. Formatos personalizados exigem width e height; A3/A4 nao aceitam essas dimensoes. ' +
      'As paginas sao as folhas fisicas do PDF, incluindo transbordamento e folhas vazias criadas pelo Chromium. ' +
      'Exclusoes preservam a geometria do documento e podem exigir impressoes adicionais. ' +
      'pageNumberStartPage nao reinicia a numeracao. Salve a resposta como arquivo, nao tente interpreta-la como JSON.',
  })
  @ApiConsumes('application/json')
  @ApiBody({
    required: true,
    schema: { $ref: getSchemaPath(CreatePdfDto) },
    examples: {
      nicolini: {
        summary: 'Nicolini: A4 sem margens adicionais',
        value: {
          html: '<!DOCTYPE html><html><body><h1>Oferta especial</h1><p>Produto de exemplo - R$ 9,99</p></body></html>',
          format: 'A4',
          orientation: 'portrait',
          marginMm: 0,
        },
      },
      a3Landscape: {
        summary: 'A3 horizontal',
        value: {
          html: '<html><body><h1>Cartaz A3 horizontal</h1></body></html>',
          format: 'A3',
          orientation: 'landscape',
          marginMm: 0,
        },
      },
      custom: {
        summary: 'Folha personalizada: A5 vertical (148 x 210 mm)',
        value: {
          html: '<html><body><h1>Documento A5</h1></body></html>',
          format: 'custom',
          width: '148mm',
          height: '210mm',
          orientation: 'portrait',
          marginMm: 5,
        },
      },
      checklog: {
        summary: 'Checklog: templates, exclusoes, contadores e textos laterais',
        value: {
          html: '<!DOCTYPE html><html><body><section>Primeira pagina</section><section style="page-break-before:always">Segunda pagina</section></body></html>',
          format: 'A4',
          orientation: 'portrait',
          marginMm: 10,
          headerHtml:
            '<div style="font-size:10px;text-align:center">Relatorio de exemplo</div>',
          footerHtml:
            '<div style="font-size:8px;text-align:right">Pagina <span class="pageNumber"></span> de <span class="totalPages"></span></div>',
          headerExcludedPages: [1],
          footerExcludedPages: [1],
          pageNumberStartPage: 2,
          leftMarginText: 'DOCUMENTO DE EXEMPLO',
          rightMarginText: 'USO INTERNO',
        },
      },
    },
  })
  @ApiCreatedResponse({
    description: 'PDF gerado. O corpo contem os bytes do arquivo.',
    headers: {
      'Content-Disposition': {
        schema: {
          type: 'string',
          example: 'attachment; filename="documento.pdf"',
        },
        description: 'Nome sugerido para download.',
      },
      'Content-Length': {
        schema: { type: 'integer', minimum: 5 },
        description: 'Tamanho do PDF em bytes.',
      },
    },
    content: {
      'application/pdf': { schema: { type: 'string', format: 'binary' } },
    },
  })
  @ApiBadRequestResponse({
    description:
      'JSON malformado; formato/orientacao/margens/dimensoes invalidos; texto lateral incompativel com WinAnsi ou longo demais.',
    type: PdfErrorDto,
    example: {
      statusCode: 400,
      message: 'marginMm deve ser um numero entre 0 e 50.',
      error: 'Bad Request',
    },
  })
  @ApiUnauthorizedResponse({
    description:
      'PDF_SERVICE_TOKEN esta configurado e o Bearer token esta ausente ou incorreto. A requisicao e rejeitada antes do parsing e da renderizacao.',
    type: PdfErrorDto,
    example: { statusCode: 401, message: 'Autenticacao de servico invalida.' },
  })
  @ApiPayloadTooLargeResponse({
    description:
      'O JSON completo excedeu PDF_MAX_REQUEST_BYTES. Reduza o lote ou ajuste o limite do servico. Com unlimited, nao ha teto do parser; limites do proxy/plataforma ainda podem se aplicar.',
    type: PdfErrorDto,
    example: {
      statusCode: 413,
      message:
        'Requisicao PDF excede o limite de 1048576 bytes. Reduza o lote ou ajuste PDF_MAX_REQUEST_BYTES no servico.',
    },
  })
  @ApiUnsupportedMediaTypeResponse({
    description: 'JSON comprimido foi rejeitado; envie o corpo sem compressao.',
    type: PdfErrorDto,
    example: { statusCode: 415, message: 'Envie JSON sem compressao.' },
  })
  @ApiServiceUnavailableResponse({
    description:
      'Capacidade de requisicoes/fila esgotada, espera na fila expirada ou servico encerrando.',
    type: PdfErrorDto,
    headers: {
      'Retry-After': {
        description:
          'Enviado quando o limite HTTP de requisicoes ativas/em espera e atingido. Aguarde este numero de segundos; pode faltar nos demais erros 503.',
        schema: { type: 'integer', example: 5 },
      },
    },
    example: {
      statusCode: 503,
      message: 'Servico PDF ocupado. Tente novamente em alguns segundos.',
    },
  })
  @ApiInternalServerErrorResponse({
    description:
      'Falha inesperada na inicializacao do Chromium, na renderizacao ou na composicao do PDF. Consulte os logs do servico.',
    type: PdfErrorDto,
    example: { statusCode: 500, message: 'Internal server error' },
  })
  async create(
    @Body()
    {
      html,
      footerHtml,
      headerHtml,
      headerExcludedPages,
      footerExcludedPages,
      pageNumberStartPage,
      leftMarginText,
      rightMarginText,
      format,
      orientation,
      width,
      height,
      marginMm,
    }: CreatePdfDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const buffer = await this.pdfService.htmlToPdf(
      html,
      headerHtml,
      footerHtml,
      {
        headerExcludedPages,
        footerExcludedPages,
        pageNumberStartPage,
        leftMarginText,
        rightMarginText,
        format,
        orientation,
        width,
        height,
        marginMm,
      },
    );

    // Cabeçalhos p/ download; remova se quiser inline
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="documento.pdf"`,
      'Content-Length': buffer.length,
    });

    return new StreamableFile(buffer);
  }
}
