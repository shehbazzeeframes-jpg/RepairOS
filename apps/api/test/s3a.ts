/** Sprint 3 A test helpers: images, uploads, price-list fixtures. */
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CountryCode, Product, Service, TicketItemsResponse } from '@repairos/contracts';
import type { PrismaClient } from '@repairos/db';
import sharp from 'sharp';
import { addMember, ownerWithShop, type Member, type OwnerWithShop } from './fixtures';
import type { Agent } from './helpers';

/** A JPEG photo carrying EXIF with a GPS block (latitude 51.5 N), plus orientation 6. */
export async function jpegWithGps(width = 64, height = 48): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } })
    .jpeg()
    .withExif({
      IFD0: { Make: 'TestCam', Model: 'GPS-1' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '0/1 7/1 0/1' },
    })
    .toBuffer();
}

export async function pngImage(width = 40, height = 30): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: { r: 0, g: 120, b: 255, alpha: 1 } } }).png().toBuffer();
}

/** A signature pad export: white PNG with a thick dark stroke covering `coverage` of the area. */
export async function signaturePng(width = 600, height = 200, coverage = 0.1): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 4, 255);
  const rows = Math.max(1, Math.round(height * coverage));
  const top = Math.floor((height - rows) / 2);
  for (let y = top; y < top + rows; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      raw[i] = 10;
      raw[i + 1] = 10;
      raw[i + 2] = 40;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

export function uploadPhoto(agent: Agent, ticketId: string, file: Buffer, fields: Record<string, string> = {}, name = 'photo.jpg', type = 'image/jpeg') {
  let req = agent.post(`/api/tickets/${ticketId}/attachments`).attach('file', file, { filename: name, contentType: type });
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req;
}

export function stage(agent: Agent, file: Buffer, purpose: 'TICKET_PHOTO' | 'SIGNATURE', fields: Record<string, string> = {}) {
  let req = agent
    .post('/api/attachments/staged')
    .attach('file', file, { filename: purpose === 'SIGNATURE' ? 'sig.png' : 'p.jpg', contentType: purpose === 'SIGNATURE' ? 'image/png' : 'image/jpeg' })
    .field('purpose', purpose);
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req;
}

/** Path + query of a signed URL (the URL host is the web app; tests call the API directly). */
export function pathOf(url: string): string {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
}

export interface ShopTeam {
  owner: OwnerWithShop;
  manager: Member;
  frontDesk: Member;
  tech: Member;
}

export async function shopTeam(app: NestExpressApplication, adminDb: PrismaClient, country: CountryCode = 'US', shopName = 'S3A Shop'): Promise<ShopTeam> {
  const owner = await ownerWithShop(app, { country, shopName });
  const [manager, frontDesk, tech] = await Promise.all([
    addMember(app, adminDb, owner.shopId, 'MANAGER', 'Maria Manager'),
    addMember(app, adminDb, owner.shopId, 'FRONT_DESK', 'Frank Desk'),
    addMember(app, adminDb, owner.shopId, 'TECHNICIAN', 'Tina Tech'),
  ]);
  return { owner, manager, frontDesk, tech };
}

export async function createService(agent: Agent, body: Record<string, unknown>): Promise<Service> {
  const res = await agent.post('/api/services').send(body);
  if (res.status !== 201) throw new Error(`create service failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as Service;
}

export async function createPart(agent: Agent, body: Record<string, unknown>): Promise<Product> {
  const res = await agent.post('/api/products').send(body);
  if (res.status !== 201) throw new Error(`create part failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as Product;
}

export async function items(agent: Agent, ticketId: string): Promise<TicketItemsResponse> {
  return (await agent.get(`/api/tickets/${ticketId}/items`).expect(200)).body as TicketItemsResponse;
}

export async function addItem(agent: Agent, ticketId: string, body: Record<string, unknown>): Promise<TicketItemsResponse> {
  const current = await items(agent, ticketId);
  const res = await agent.post(`/api/tickets/${ticketId}/items`).send({ itemsVersion: current.itemsVersion, ...body });
  if (res.status !== 201) throw new Error(`add item failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as TicketItemsResponse;
}

export const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' as const });
