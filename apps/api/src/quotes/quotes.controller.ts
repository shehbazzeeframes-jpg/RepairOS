import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import {
  AddTicketItemInput,
  FromEstimateInput,
  type QuoteRevisionListResponse,
  type QuoteSettings,
  RecordQuoteDecisionInput,
  type RecordDecisionResponse,
  RemoveTicketItemInput,
  RemoveTicketItemQuery,
  SendQuoteInput,
  type SendQuoteResponse,
  type TicketItemsResponse,
  UpdateQuoteSettingsInput,
  UpdateTicketItemInput,
} from '@repairos/contracts';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ZodBody, ZodValidationPipe } from '../common/zod';
import { type AddItemData, QuotesService, type RecordDecisionData, type SendQuoteData, type UpdateItemData } from './quotes.service';

/**
 * Ticket lines and the quote (story §2). `tickets.edit` is the floor for writes; price overrides and discounts also
 * need `pos.discount` (403 FORBIDDEN naming the fields, checked in the service per `linePermissionProblems`).
 */
@Controller('tickets/:id')
export class TicketQuoteController {
  constructor(@Inject(QuotesService) private readonly quotes: QuotesService) {}

  @RequirePermission('tickets.view')
  @Get('items')
  items(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<TicketItemsResponse> {
    return this.quotes.items(actor, id);
  }

  @RequirePermission('tickets.edit')
  @Post('items')
  @HttpCode(201)
  add(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(AddTicketItemInput) input: AddItemData): Promise<TicketItemsResponse> {
    return this.quotes.addItem(actor, id, input);
  }

  @RequirePermission('tickets.edit')
  @Post('items/from-estimate')
  @HttpCode(201)
  fromEstimate(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(FromEstimateInput) input: FromEstimateInput): Promise<TicketItemsResponse> {
    return this.quotes.fromEstimate(actor, id, input.itemsVersion);
  }

  @RequirePermission('tickets.edit')
  @Patch('items/:itemId')
  update(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @ZodBody(UpdateTicketItemInput) input: UpdateItemData,
  ): Promise<TicketItemsResponse> {
    return this.quotes.updateItem(actor, id, itemId, input);
  }

  @RequirePermission('tickets.edit')
  @Delete('items/:itemId')
  remove(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Query() query: unknown,
    @Body() body: unknown,
  ): Promise<TicketItemsResponse> {
    const q = new ZodValidationPipe(RemoveTicketItemQuery).transform(query ?? {});
    const b = new ZodValidationPipe(RemoveTicketItemInput).transform(body ?? {});
    return this.quotes.removeItem(actor, id, itemId, b.itemsVersion, q.withIncluded, new Date(), { returnToStock: b.returnToStock, returnLineIds: b.returnLineIds });
  }

  @RequirePermission('tickets.edit')
  @Post('quote/send')
  @HttpCode(201)
  send(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SendQuoteInput) input: SendQuoteData): Promise<SendQuoteResponse> {
    return this.quotes.send(actor, id, input);
  }

  @RequirePermission('tickets.edit')
  @Post('quote/decision')
  @HttpCode(201)
  decision(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(RecordQuoteDecisionInput) input: RecordDecisionData): Promise<RecordDecisionResponse> {
    return this.quotes.decide(actor, id, input);
  }

  @RequirePermission('tickets.view')
  @Get('quote/revisions')
  revisions(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<QuoteRevisionListResponse> {
    return this.quotes.revisions(actor, id);
  }
}

/** Settings → Tickets: quote & signature settings. */
@Controller('shop/quote-settings')
export class QuoteSettingsController {
  constructor(@Inject(QuotesService) private readonly quotes: QuotesService) {}

  @RequirePermission('settings.view')
  @Get()
  get(@CurrentActor() actor: Actor): Promise<QuoteSettings> {
    return this.quotes.getSettings(actor);
  }

  @RequirePermission('settings.manage')
  @Patch()
  update(@CurrentActor() actor: Actor, @ZodBody(UpdateQuoteSettingsInput) input: UpdateQuoteSettingsInput): Promise<QuoteSettings> {
    return this.quotes.updateSettings(actor, input);
  }
}
