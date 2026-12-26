---
title: "Import products and services"
summary: "Load your parts, accessories and repair prices from a spreadsheet."
area: importing
roles: [OWNER, MANAGER]
markets: [all]
routes: ["/inventory/products", "/settings/price-list"]
status: published
updated: 2026-12-20
order: 3
related: [build-your-price-list, products-stock-and-stock-takes, import-customers-and-devices]
keywords: [import, export, csv, products, services, price list, inventory, sku, spreadsheet]
---

Products (parts and accessories) and services (repair prices) each have their own CSV import. Both check the whole file first and show what will change, so nothing is saved until you confirm. Owners and managers can import.

# Products

1. Open **Inventory → Products** and press **Import**.
2. Upload a CSV file: UTF-8, comma or semicolon separated, up to 5,000 rows, with column names in the first row. **Download the template** to start from examples.
3. **Match columns**: check which column is the name, SKU, price, cost, barcode, category, stock and so on. Name and Price are required.
4. Choose what happens **when the SKU already exists**: update the product (the default) or skip the row.
5. **Check** shows how many products will be created, updated or left unchanged, and any errors per row.
6. Press **Import**. Download the rows with errors if there were any, fix them and import again.

Opening stock in the file is recorded as a stock movement. It's ignored for products that already have stock history.

# Services (price list)

1. Open **Settings → Price list** and press **Import**.
2. Upload a CSV file of up to 5,000 rows. **Download the template (with examples)** first.
3. **Check** lists what will be created, updated or unchanged, and the problems in each row.
4. Press **Import**.

A check is valid for 30 minutes. If it's older, upload the file again.

# Export

Both pages have **Export**, which downloads the same columns. Edit the file and import it again to make many changes at once: rows that didn't change are left alone.
