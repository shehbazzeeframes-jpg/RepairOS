/**
 * Sprint 4 purchasing demo data (story §7–§9), run after `seedPricing` (which recreates the shop's parts and removes its
 * POs, receipts, movements and stock levels). Per shop:
 *  - three fictional suppliers (one archived), with contact details and lead times;
 *  - up to six parts (by SKU) start tracking stock, with reorder points and preferred suppliers;
 *  - PO-0001 RECEIVED (a delivery 12 days ago, RECEIVE_PO movements through `applyStockMovements`, so Σ movements =
 *    on-hand and the average cost is the receipt cost), PO-0002 PARTIALLY_RECEIVED, PO-0003 ORDERED and overdue,
 *    PO-0004 DRAFT. With the four seeded parts the low-stock list shows one Out row and two "Covered by PO" rows.
 * Re-running replaces these suppliers and POs and resets the PO counter to the next free number.
 */
import type { CountryCode, PrismaClient } from '@prisma/client';
import { applyStockMovements } from './stock';

export interface SeedPurchasingShop {
  id: string;
  country: CountryCode;
  ownerId: string;
  /** A manager or front-desk user who received the deliveries (defaults to the owner). */
  receiverId?: string;
}

const SUPPLIERS: Record<CountryCode, { name: string; contactName: string; email: string; phone: string; accountNumber: string; leadTimeDays: number; address: string }[]> = {
  US: [
    { name: 'Northwind Phone Parts', contactName: 'Dana Ortiz', email: 'orders@northwind-parts.test', phone: '+12125550181', accountNumber: 'NW-20417', leadTimeDays: 3, address: '410 Commerce Way, Austin, TX 78701' },
    { name: 'Bluebird Mobile Supply', contactName: 'Sam Lee', email: 'sales@bluebird-supply.test', phone: '+13125550127', accountNumber: 'BB-5521', leadTimeDays: 5, address: '88 Lake St, Chicago, IL 60601' },
    { name: 'Old Harbor Wholesale', contactName: 'Pat Kim', email: 'hello@oldharbor.test', phone: '+16175550164', accountNumber: 'OH-11', leadTimeDays: 10, address: '2 Pier Rd, Boston, MA 02110' },
  ],
  GB: [
    { name: 'Thames Parts Direct', contactName: 'Amelia Hart', email: 'trade@thamesparts.test', phone: '+442079460958', accountNumber: 'TPD-3381', leadTimeDays: 2, address: '12 Wharf Road, London N1 7GR' },
    { name: 'Pennine Mobile Spares', contactName: 'Owen Price', email: 'orders@penninespares.test', phone: '+441614960321', accountNumber: 'PMS-0907', leadTimeDays: 4, address: '5 Mill Lane, Manchester M4 1AB' },
    { name: 'Severn Trade Supplies', contactName: 'Ruth Evans', email: 'sales@severntrade.test', phone: '+441174960455', accountNumber: 'STS-77', leadTimeDays: 7, address: '40 Quay Street, Bristol BS1 4DJ' },
  ],
  PK: [
    { name: 'Hall Road Spares House', contactName: 'Bilal Ahmed', email: 'orders@hallroadspares.test', phone: '+924235550123', accountNumber: 'HRS-1204', leadTimeDays: 1, address: 'Shop 14, Hall Road, Lahore' },
    { name: 'Saddar Mobile Wholesale', contactName: 'Ayesha Khan', email: 'sales@saddarwholesale.test', phone: '+922135550188', accountNumber: 'SMW-310', leadTimeDays: 3, address: 'Plot 7, Saddar, Karachi' },
    { name: 'Blue Area Parts Co', contactName: 'Usman Tariq', email: 'hello@blueareaparts.test', phone: '+925135550142', accountNumber: 'BAP-45', leadTimeDays: 5, address: 'Office 3, Blue Area, Islamabad' },
  ],
};

const DAY = 86_400_000;
const dateOnly = (d: Date) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`);

export async function seedPurchasing(prisma: PrismaClient, shop: SeedPurchasingShop): Promise<void> {
  const receiverId = shop.receiverId ?? shop.ownerId;
  const now = Date.now();
  await prisma.$transaction(
    async (tx) => {
      // seedPricing already removed this shop's POs, receipts, movements, levels and parts; suppliers are ours.
      await tx.product.updateMany({ where: { shopId: shop.id }, data: { preferredSupplierId: null } });
      await tx.purchaseOrderReceipt.deleteMany({ where: { shopId: shop.id } });
      await tx.purchaseOrderLine.deleteMany({ where: { shopId: shop.id } });
      await tx.purchaseOrder.deleteMany({ where: { shopId: shop.id } });
      await tx.supplier.deleteMany({ where: { shopId: shop.id } });
      await tx.$executeRaw`SELECT app_ensure_inventory_defaults(${shop.id})`;

      const suppliers = [];
      for (const [i, s] of SUPPLIERS[shop.country].entries()) {
        suppliers.push(
          await tx.supplier.create({
            data: { shopId: shop.id, ...s, notes: i === 0 ? 'Order before 2 pm for next-day delivery.' : null, archivedAt: i === 2 ? new Date(now - 30 * DAY) : null, createdByUserId: shop.ownerId },
          }),
        );
      }
      const [main, second] = suppliers as [(typeof suppliers)[number], (typeof suppliers)[number]];

      const parts = await tx.product.findMany({ where: { shopId: shop.id, archivedAt: null }, orderBy: { sku: 'asc' }, take: 6 });
      // [reorderPoint, reorderQty, preferred supplier]
      const plan: [number, number | null, string | null][] = [
        [3, 5, main.id],
        [6, 10, main.id],
        [2, null, second.id],
        [3, 4, second.id],
        [2, 5, main.id],
        [1, null, null],
      ];
      for (const [i, p] of parts.entries()) {
        const [reorderPoint, reorderQty, preferredSupplierId] = plan[i]!;
        await tx.product.update({ where: { id: p.id }, data: { trackStock: true, reorderPoint, reorderQty, preferredSupplierId, supplierSku: `SUP-${p.sku}` } });
      }
      const cost = (i: number) => parts[i]?.costMinor ?? 0;

      let number = 0;
      const createPo = async (o: {
        supplierId: string;
        status: string;
        createdDaysAgo: number;
        orderedDaysAgo?: number;
        expectedInDays?: number;
        receivedDaysAgo?: number;
        lines: { part: number; qty: number }[];
      }) => {
        const lines = o.lines.filter((l) => parts[l.part]);
        if (lines.length === 0) return null;
        number += 1;
        const total = lines.reduce((n, l) => n + l.qty * cost(l.part), 0);
        const po = await tx.purchaseOrder.create({
          data: {
            shopId: shop.id,
            number,
            supplierId: o.supplierId,
            status: o.status,
            createdAt: new Date(now - o.createdDaysAgo * DAY),
            orderedAt: o.orderedDaysAgo !== undefined ? new Date(now - o.orderedDaysAgo * DAY) : null,
            expectedAt: o.expectedInDays !== undefined ? dateOnly(new Date(now + o.expectedInDays * DAY)) : null,
            receivedAt: o.receivedDaysAgo !== undefined ? new Date(now - o.receivedDaysAgo * DAY) : null,
            supplierNote: 'Please include the invoice in the box.',
            internalNote: o.status === 'DRAFT' ? 'Check the price before ordering.' : null,
            totalCostMinor: total,
            createdByUserId: shop.ownerId,
          },
        });
        const rows = [];
        for (const [position, l] of lines.entries()) {
          const p = parts[l.part]!;
          rows.push(
            await tx.purchaseOrderLine.create({
              data: {
                shopId: shop.id,
                purchaseOrderId: po.id,
                position,
                productId: p.id,
                description: p.name,
                supplierSku: `SUP-${p.sku}`,
                qtyOrdered: l.qty,
                unitCostMinor: cost(l.part),
                lineTotalMinor: l.qty * cost(l.part),
              },
            }),
          );
        }
        return { po, rows };
      };
      const receive = async (made: NonNullable<Awaited<ReturnType<typeof createPo>>>, daysAgo: number, qty: (lineIndex: number) => number) => {
        const take = made.rows.map((line, i) => ({ line, q: qty(i) })).filter((x) => x.q > 0);
        if (take.length === 0) return;
        const receipt = await tx.purchaseOrderReceipt.create({
          data: { shopId: shop.id, purchaseOrderId: made.po.id, number: 1, note: 'Invoice 4471', receivedByUserId: receiverId, createdAt: new Date(now - daysAgo * DAY) },
        });
        await applyStockMovements(
          tx,
          { shopId: shop.id, userId: receiverId },
          take.map(({ line, q }) => ({
            productId: line.productId,
            kind: 'RECEIVE_PO' as const,
            quantity: q,
            unitCostMinor: line.unitCostMinor,
            purchaseOrderId: made.po.id,
            purchaseOrderLineId: line.id,
            receiptId: receipt.id,
          })),
        );
        for (const { line, q } of take) await tx.purchaseOrderLine.update({ where: { id: line.id }, data: { qtyReceived: q } });
      };

      // PO-0001: received in full 12 days ago (parts 0 and 2 → on hand 10 and 2; part 1 stays at 0 = Out).
      const po1 = await createPo({ supplierId: main.id, status: 'RECEIVED', createdDaysAgo: 16, orderedDaysAgo: 15, expectedInDays: -12, receivedDaysAgo: 12, lines: [{ part: 0, qty: 10 }, { part: 2, qty: 2 }] });
      if (po1) await receive(po1, 12, (i) => po1.rows[i]!.qtyOrdered);
      // PO-0002: partly received (part 3: 2 of 6) → part 3 low but covered by this PO.
      const po2 = await createPo({ supplierId: second.id, status: 'PARTIALLY_RECEIVED', createdDaysAgo: 6, orderedDaysAgo: 6, expectedInDays: 2, lines: [{ part: 3, qty: 6 }, { part: 4, qty: 4 }] });
      if (po2) await receive(po2, 3, (i) => (i === 0 ? 2 : 0));
      // PO-0003: ordered, expected 2 days ago and nothing arrived (overdue) → part 2 (low) covered.
      await createPo({ supplierId: second.id, status: 'ORDERED', createdDaysAgo: 5, orderedDaysAgo: 5, expectedInDays: -2, lines: [{ part: 2, qty: 5 }, { part: 5, qty: 2 }] });
      // PO-0004: a draft for the part that ran out (a draft does not cover it, so it stays on the low-stock list).
      await createPo({ supplierId: main.id, status: 'DRAFT', createdDaysAgo: 1, lines: [{ part: 0, qty: 3 }, { part: 1, qty: 6 }] });

      await tx.shopInventorySettings.update({ where: { shopId: shop.id }, data: { nextPoNumber: number + 1 } });
      console.log(`[seed]   purchasing: ${suppliers.length} suppliers, ${number} purchase orders, ${parts.length} tracked parts`);
    },
    { timeout: 60_000 },
  );
}
