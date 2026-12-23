import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class PdfErrorDto {
  @ApiProperty({ description: 'Status HTTP do erro.', example: 400 })
  statusCode: number;

  @ApiProperty({
    description: 'Descricao do erro; pode conter uma lista de mensagens.',
    oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
    example: 'marginMm deve ser um numero entre 0 e 50.',
  })
  message: string | string[];

  @ApiPropertyOptional({
    description:
      'Nome do erro HTTP quando fornecido pelo NestJS. Erros do parser e de autenticacao podem omitir este campo.',
    example: 'Bad Request',
  })
  error?: string;
}
