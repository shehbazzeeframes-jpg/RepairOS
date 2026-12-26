---
title: "Products, stock and stock takes"
summary: "Add parts and accessories, keep stock levels right and count your shelves."
area: inventory
roles: [OWNER, MANAGER]
markets: [all]
routes: ["/inventory/products", "/inventory/products/[id]", "/inventory/stock-take", "/inventory/stock-take/[id]", "/inventory/movements", "/settings/inventory"]
status: published
updated: 2026-12-20
order: 1
related: [purchase-orders, import-products-and-services, barcode-scanners]
keywords: [inventory, stock, product, part, accessory, adjust, count, stock take, low stock, reorder, cost]
---

Inventory holds the parts you use in repairs and the accessories you sell. Stock only changes through a recorded movement, such as a sale, a part used on a ticket, a delivery or an adjustment, so you can always see why a number changed.

# Add a product

1. Open **Inventory → Products** and press **New product**.
2. Enter the name, price, barcode or SKU, and category.
3. Leave **Track stock** on for things you count. Turn it off for things you don't, such as cables you buy in bulk.
4. Set a **reorder point** so RepairOS warns you when stock is low.

Only owners and managers see costs and margins. Front desk and technicians see stock levels but never cost.

# Use parts on a ticket

On a ticket's quote, search for the part and add it. The stock goes down when the part is added and comes back if you remove it or cancel the ticket. You'll see a warning if there isn't enough stock.

# Adjust stock

On a product's page, owners and managers can:

- **Adjust stock** up or down with a reason (damaged, lost or stolen, returned to supplier, found, correction…).
- **Set count** to the number on the shelf.
- **Receive stock** that arrived without a purchase order.

Every change is listed under **Inventory → Movements** and on the product's history.

# Do a stock take

1. Open **Inventory → Stock take** and press **New count**. Choose what to count: all tracked products, one category, or only low and negative stock.
2. Count the shelf. Scan each item (each scan adds 1), or type the count next to it. Counts are saved as you go, so you can leave and **Continue counting** later.
3. Press **Review and post** to see the differences, then **Post count** to set the stock to what you counted.

Products you didn't count keep their stock, unless you tick **Set products that weren't counted to 0**. Only one count can be open at a time.

# Low stock

When a product reaches its reorder point, it shows on the dashboard's low-stock tile and in the **Low stock** report. Owners and managers can turn on a daily low-stock email in **My profile**. To reorder, see [Purchase orders](/help/purchase-orders).
