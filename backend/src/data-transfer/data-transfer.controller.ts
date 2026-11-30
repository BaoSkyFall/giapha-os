import { Body, Controller, Get, HttpCode, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { NotifiesAiReload } from '../ai/notifies-ai-reload.decorator';
import { Authz } from '../common/authz/matrix';
import { exportToCsvZip } from './csv';
import { DataTransferService } from './data-transfer.service';
import { exportToGedcom } from './gedcom';

const fileName = (ext: string) => `giapha-export-${new Date().toISOString().split('T')[0]}.${ext}`;

/** Backup / restore of the family tree (admin only). */
@Authz('admin.data')
@Controller('data-transfer')
export class DataTransferController {
  constructor(private readonly transfer: DataTransferService) {}

  /** format=json (default, same payload as the old exportData action) | csv (ZIP) | gedcom. */
  @Get('export')
  async export(
    @Res({ passthrough: true }) res: Response,
    @Query('format') format?: string,
    @Query('root') root?: string,
  ) {
    const data = await this.transfer.exportData(root || undefined);
    if (format === 'csv') {
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName('zip')}"`);
      res.send(exportToCsvZip(data));
      return;
    }
    if (format === 'gedcom' || format === 'ged') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName('ged')}"`);
      res.send(exportToGedcom(data));
      return;
    }
    return data;
  }

  /** Replaces all persons + relationships in one transaction (rollback on any bad row). */
  @Post('import')
  @HttpCode(200)
  @NotifiesAiReload()
  import(@Body() body: unknown) {
    return this.transfer.importData(body);
  }
}
