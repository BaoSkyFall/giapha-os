import { Body, Controller, Get, HttpCode, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { Public } from '../common/decorators/public.decorator';
import { AiServiceKeyGuard } from './ai-service-key.guard';
import {
  parseBody,
  patchDocumentsSchema,
  putDocumentsSchema,
  vectorSearchSchema,
} from './ai.schemas';
import { AiService } from './ai.service';

/** Service-to-service endpoints for the AI (rag) service: no user auth, X-AI-Service-Key only. */
@Public()
@UseGuards(AiServiceKeyGuard)
@Controller('ai')
export class AiController {
  constructor(private readonly ai: AiService) {}

  @Get('graph-snapshot')
  graphSnapshot(@Query('include') include?: string) {
    const parts = (include ?? '').split(',').map((s) => s.trim());
    return this.ai.graphSnapshot(parts.includes('blog'));
  }

  @Post('vector-search')
  @HttpCode(200)
  vectorSearch(@Body() body: unknown) {
    return this.ai.vectorSearch(parseBody(vectorSearchSchema, body));
  }

  @Get('documents/index')
  documentsIndex() {
    return this.ai.documentsIndex();
  }

  @Put('documents')
  replaceDocuments(@Body() body: unknown) {
    return this.ai.replaceDocuments(parseBody(putDocumentsSchema, body).documents);
  }

  @Patch('documents')
  patchDocuments(@Body() body: unknown) {
    const { upserts, deletes } = parseBody(patchDocumentsSchema, body);
    return this.ai.patchDocuments(upserts, deletes);
  }
}
