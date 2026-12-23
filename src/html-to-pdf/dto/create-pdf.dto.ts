import {
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsNumber,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { PageOptions } from '../page-options';

export class CreatePdfDto implements PageOptions {
  @ApiProperty({
    description:
      'HTML bruto ou documento completo. CSS, imagens e fontes sao interpretados pelo Chromium. Envie apenas HTML confiavel; recursos externos devem ser acessiveis ao servidor.',
    example: '<!DOCTYPE html><html><body><h1>Meu documento</h1></body></html>',
  })
  @IsString()
  html: string; // html bruto ou <html> completo
  @ApiPropertyOptional({
    description:
      'Margem uniforme em mm. Zero usa a folha inteira, sem remover margens/padding do HTML. Quando omitido, mantem o legado: 10 px nas laterais e zero em cima/embaixo.',
    minimum: 0,
    maximum: 50,
    example: 0,
  })
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsNumber()
  @Min(0)
  @Max(50)
  marginMm?: number;
  @ApiPropertyOptional({
    description:
      'Template HTML nativo do rodape, isolado do CSS do documento. Use estilos inline e reserve margem suficiente. As classes pageNumber e totalPages exibem a numeracao fisica.',
    example:
      '<div style="font-size:8px;width:100%;text-align:right">Pagina <span class="pageNumber"></span> de <span class="totalPages"></span></div>',
  })
  @IsOptional()
  @IsString()
  footerHtml?: string; // opcional
  @ApiPropertyOptional({
    description:
      'Template HTML nativo do cabecalho, isolado do CSS do documento. Use estilos inline e reserve margem suficiente. Templates sem largura explicita usam um container de largura total.',
    example:
      '<div style="font-size:10px;text-align:center">Meu relatorio</div>',
  })
  @IsOptional()
  @IsString()
  headerHtml?: string; // opcional

  @ApiPropertyOptional({
    description:
      'Formato fisico da folha. A3/A4 nao aceitam width/height. custom exige as duas dimensoes.',
    enum: ['A3', 'A4', 'custom'],
    default: 'A4',
    example: 'A4',
  })
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(['A3', 'A4', 'custom'])
  format?: PageOptions['format'];

  @ApiPropertyOptional({
    description:
      'Orientacao da folha. Para custom, informe as dimensoes na base vertical; landscape gira a folha.',
    enum: ['portrait', 'landscape'],
    default: 'portrait',
    example: 'portrait',
  })
  @ValidateIf((_, value: unknown) => value !== undefined)
  @IsIn(['portrait', 'landscape'])
  orientation?: PageOptions['orientation'];

  @ApiPropertyOptional({
    description:
      'Largura positiva com unidade mm, cm, in ou px. Obrigatoria apenas com format: custom; proibida em A3/A4.',
    pattern: '^(?=.*[1-9])\\d+(?:\\.\\d+)?(?:mm|cm|in|px)$',
    example: '148mm',
  })
  @ValidateIf(
    (object: CreatePdfDto, value: unknown) =>
      object.format === 'custom' || value !== undefined,
  )
  @IsString()
  width?: string;

  @ApiPropertyOptional({
    description:
      'Altura positiva com unidade mm, cm, in ou px. Obrigatoria apenas com format: custom; proibida em A3/A4.',
    pattern: '^(?=.*[1-9])\\d+(?:\\.\\d+)?(?:mm|cm|in|px)$',
    example: '210mm',
  })
  @ValidateIf(
    (object: CreatePdfDto, value: unknown) =>
      object.format === 'custom' || value !== undefined,
  )
  @IsString()
  height?: string;

  @ApiPropertyOptional({
    description:
      'Texto literal vertical a esquerda, de baixo para cima, em todas as paginas fisicas. Helvetica preta, 9 pt (reduz ate 4 pt), centro a 5 mm da borda. Nao reserva margem e pode sobrepor o conteudo. Espacos sao normalizados; vazio e ignorado. Caracteres fora de WinAnsi (como emojis) ou texto que nao caiba retornam 400.',
    example: 'DOCUMENTO DE EXEMPLO',
  })
  @IsOptional()
  @IsString()
  leftMarginText?: string;

  @ApiPropertyOptional({
    description:
      'Texto literal vertical a direita, de cima para baixo. Mesmas regras de fonte, espaco e caracteres de leftMarginText. As exclusoes de header/footer nao ocultam textos laterais.',
    example: 'USO INTERNO',
  })
  @IsOptional()
  @IsString()
  rightMarginText?: string;

  @ApiPropertyOptional({
    description:
      'Paginas fisicas (a partir de 1) onde o cabecalho fica oculto. Inclui templates e tags semanticas header do HTML, preservando o espaco. Paginas inexistentes nao alteram o PDF.',
    type: [Number],
    items: { type: 'integer', minimum: 1 },
    example: [1],
  })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(1, { each: true })
  headerExcludedPages?: number[];

  @ApiPropertyOptional({
    description:
      'Paginas fisicas (a partir de 1) onde o rodape inteiro fica oculto, incluindo templates, tags footer e numeracao. Tem precedencia sobre pageNumberStartPage.',
    type: [Number],
    items: { type: 'integer', minimum: 1 },
    example: [1],
  })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(1, { each: true })
  footerExcludedPages?: number[];

  @ApiPropertyOptional({
    description:
      'Primeira pagina fisica em que os placeholders pageNumber e totalPages do rodape aparecem. Nao reinicia a contagem: com 2, a segunda pagina exibe 2. Quando omitido, a numeracao aparece desde a primeira pagina.',
    type: 'integer',
    minimum: 1,
    default: 1,
    example: 2,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  pageNumberStartPage?: number;
}
