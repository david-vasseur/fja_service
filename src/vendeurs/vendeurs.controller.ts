import {
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { FingerprintGuard, Roles } from '../auth/fingerprint.guard.js';
import { UserRole } from '../generated/prisma/browser.js';
import {
  VendeursService,
  type UpsertVendeurDto,
} from './vendeurs.service.js';

@Controller('vendeurs')
@UseGuards(FingerprintGuard)
@Roles(UserRole.ADMIN)
export class VendeursController {
  private readonly logger = new Logger(VendeursController.name);

  constructor(private readonly vendeursService: VendeursService) {}

  @Get()
  findAll() {
    return this.vendeursService.findAll();
  }

  @Get(':id/contrat-data')
  findOneForContract(@Param('id') id: string) {
    this.logger.log(`[GET /vendeurs/${id}/contrat-data]`);
    return this.vendeursService.findOneForContract(id);
  }

  @Post()
  create(@Body() body: UpsertVendeurDto) {
    this.logger.log(
      `[POST /vendeurs] keys=[${Object.keys(body ?? {}).join(',')}]`,
    );
    return this.vendeursService.create(body);
  }

  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() body: Partial<UpsertVendeurDto>,
  ) {
    this.logger.log(
      `[PATCH /vendeurs/${id}] keys=[${Object.keys(body ?? {}).join(',')}]`,
    );
    return this.vendeursService.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    this.logger.log(`[DELETE /vendeurs/${id}]`);
    return this.vendeursService.remove(id);
  }
}
