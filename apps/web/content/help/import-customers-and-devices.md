---
title: "Import customers and devices"
summary: "Bring your customers and their devices across from your old system or a spreadsheet."
area: importing
roles: [OWNER, MANAGER]
markets: [US, GB, PK]
routes: ["/customers/import", "/settings/imports", "/settings/imports/[batchId]"]
video:
  provider: none
  title: "Import customers and devices"
status: published
updated: 2026-12-20
order: 1
related: [import-open-repairs, import-products-and-services, getting-started-in-15-minutes]
keywords: [import, csv, customers, devices, migrate, repairdesk, repairshopr, square, spreadsheet, excel, undo]
---

You can import your customers and their devices from a CSV file, for example an export from RepairDesk, RepairShopr or Square, or a spreadsheet you kept yourself. Owners and managers can import.

**Nothing is saved until you check the file and press Import**, and no messages are sent to customers.

# Before you start

- Save the file as **CSV** (in Excel: **File → Save as → CSV UTF-8**). Up to 4 MB and 20,000 rows; split bigger files.
- Use **one row per customer**. Add a row for each extra device, with the same customer details.
- Download **the template** from the import page to see the columns, with example rows for your country.
- Passcodes are **never imported**. Ask the customer at the counter.

# Import

1. Open **Customers → Import**.
2. **Upload** your CSV file.
3. **Match columns**: RepairOS matches your columns to its fields, such as First name, Phone or IMEI. Check them and change any that are wrong. You need at least a name or a phone column.
4. Choose what happens **when a customer already exists**: skip the row (the default; new devices are still added), or fill in empty fields only.
5. Press **Check rows**. The **dry run** shows what will happen to every row: created, skipped, merged, warnings and errors. Download the result as CSV if you want to fix rows in your file.
6. Press **Import** and confirm.

You can leave the page while it runs. We'll email you when it's done. Rows with errors are left out; download them, fix them and import the file again. Rows already imported are skipped.

:::market GB
**Marketing consent:** only import consent you can prove you collected. Imported consent is labelled "Imported from previous system" on each customer.
:::

:::market US
Phone numbers without a country code are read as US numbers.
:::

:::market PK
Phone numbers without a country code are read as Pakistani numbers, for example 0300 1234567.
:::

# Undo an import

For 7 days you can undo an import in **Settings → Imports**, as long as nothing it created has been used, for example on a new ticket. Undo permanently deletes the customers and devices the import created. Details it filled in on existing customers stay.

# Need help?

Send us your export from your old system with **Contact support** (choose **Import help**) and we'll help you match the columns.
