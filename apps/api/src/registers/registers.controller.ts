import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  AddRegisterSessionNoteInput,
  CloseCheckInput,
  type CloseCheckResponse,
  CloseRegisterSessionInput,
  type CashMovementResponse,
  CreateCashMovementInput,
  CreateRegisterInput,
  DrawerCheckInput,
  type DrawerCheckResponse,
  OpenRegisterSessionInput,
  type Register,
  RegisterListQuery,
  type RegisterListResponse,
  type RegisterSessionDto,
  RegisterSessionListQuery,
  type RegisterSessionListResponse,
  type SalesSettings,
  UpdateRegisterInput,
} from '@repairos/contracts';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ZodBody, ZodQuery } from '../common/zod';
import { requireSalesKey } from './idempotency';
import { RegistersService } from './registers.service';
import { parseSalesSettingsPatch, SalesSettingsService } from './sales-settings.service';
import { type CashMovementData, RegisterSessionsService } from './sessions.service';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';

/** Story §1 ST1: Settings → Sales & registers. Read with `pos.sell` (the POS needs methods, rounding, print defaults). */
@Controller('shop/sales-settings')
export class SalesSettingsController {
  constructor(@Inject(SalesSettingsService) private readonly settings: SalesSettingsService) {}

  @RequirePermission('pos.sell')
  @Get()
  get(@CurrentActor() actor: Actor): Promise<SalesSettings> {
    return this.settings.get(actor);
  }

  /** Validated in `parseSalesSettingsPatch` (duplicate method labels are 409 PAYMENT_METHOD_DUPLICATE, not 400). */
  @RequirePermission('settings.manage')
  @Patch()
  update(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<SalesSettings> {
    return this.settings.update(actor, parseSalesSettingsPatch(body));
  }
}

/** Story §1 ST2 (registers) and RG1 (open a session on a register). */
@Controller('registers')
export class RegistersController {
  constructor(
    @Inject(RegistersService) private readonly registers: RegistersService,
    @Inject(RegisterSessionsService) private readonly sessions: RegisterSessionsService,
  ) {}

  @RequirePermission('pos.sell')
  @Get()
  list(
    @CurrentActor() actor: Actor,
    @ZodQuery(RegisterListQuery) q: { archived: 'active' | 'archived' | 'all' },
  ): Promise<RegisterListResponse> {
    return this.registers.list(actor, q.archived);
  }

  @RequirePermission('settings.manage')
  @Post()
  create(
    @CurrentActor() actor: Actor,
    @ZodBody(CreateRegisterInput) input: CreateRegisterInput,
  ): Promise<Register> {
    return this.registers.create(actor, input);
  }

  @RequirePermission('settings.manage')
  @Patch(':id')
  rename(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @ZodBody(UpdateRegisterInput) input: UpdateRegisterInput,
  ): Promise<Register> {
    return this.registers.rename(actor, id, input);
  }

  @RequirePermission('settings.manage')
  @Post(':id/archive')
  @HttpCode(200)
  archive(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Register> {
    return this.registers.archive(actor, id);
  }

  @RequirePermission('settings.manage')
  @Post(':id/restore')
  @HttpCode(200)
  restore(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Register> {
    return this.registers.restore(actor, id);
  }

  /** RG1: open with a counted float (Idempotency-Key, scope `register.open`) → 201 `RegisterSessionDto`. */
  @RequirePermission('register.operate')
  @Post(':id/sessions')
  open(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @ZodBody(OpenRegisterSessionInput) input: OpenRegisterSessionInput,
  ): Promise<RegisterSessionDto> {
    return this.sessions.open(actor, id, input, requireSalesKey(key));
  }
}

/** Story §2 RG2–RG5: sessions, pay in/out, the blind close, history and notes. */
@Controller('register-sessions')
export class RegisterSessionsController {
  constructor(
    @Inject(RegisterSessionsService) private readonly sessions: RegisterSessionsService,
  ) {}

  /** `reports.view`, or `mine=true` ("Sessions I closed") with `register.operate`; checked in the service. */
  @RequirePermission('register.operate')
  @Get()
  list(
    @CurrentActor() actor: Actor,
    @ZodQuery(RegisterSessionListQuery) q: RegisterSessionListQuery,
  ): Promise<RegisterSessionListResponse> {
    return this.sessions.list(actor, q);
  }

  /** Full view with `reports.view`, operator view (no expected cash) otherwise. */
  @RequirePermission('register.operate')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<RegisterSessionDto> {
    return this.sessions.get(actor, id);
  }

  @RequirePermission('register.operate')
  @Post(':id/cash-movements')
  cashMovement(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @ZodBody(CreateCashMovementInput) input: CashMovementData,
  ): Promise<CashMovementResponse> {
    return this.sessions.cashMovement(actor, id, input, requireSalesKey(key));
  }

  @RequirePermission('register.operate')
  @Post(':id/drawer-check')
  @HttpCode(200)
  drawerCheck(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @ZodBody(DrawerCheckInput) input: { amountMinor: number },
  ): Promise<DrawerCheckResponse> {
    return this.sessions.drawerCheck(actor, id, input.amountMinor);
  }

  /** G17: no Idempotency-Key; each call is one stored count attempt. */
  @RequirePermission('register.operate')
  @Post(':id/close/check')
  @HttpCode(200)
  @AllowedWhenReadOnly('register_close')
  closeCheck(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @ZodBody(CloseCheckInput) input: CloseCheckInput,
  ): Promise<CloseCheckResponse> {
    return this.sessions.closeCheck(actor, id, input);
  }

  @RequirePermission('register.operate')
  @Post(':id/close')
  @HttpCode(200)
  @AllowedWhenReadOnly('register_close')
  close(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Headers('idempotency-key') key: string | undefined,
    @ZodBody(CloseRegisterSessionInput) input: CloseRegisterSessionInput,
  ): Promise<RegisterSessionDto> {
    return this.sessions.close(actor, id, input, requireSalesKey(key));
  }

  @RequirePermission('reports.view')
  @Post(':id/notes')
  addNote(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @ZodBody(AddRegisterSessionNoteInput) input: AddRegisterSessionNoteInput,
  ): Promise<RegisterSessionDto> {
    return this.sessions.addNote(actor, id, input);
  }
}
