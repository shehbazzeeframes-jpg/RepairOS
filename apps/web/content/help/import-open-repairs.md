---
title: "Import open repairs"
summary: "Bring repairs that are still in the shop across, including deposits paid before RepairOS."
area: importing
roles: [OWNER, MANAGER]
markets: [all]
routes: ["/tickets/import"]
status: published
updated: 2026-12-20
order: 2
related: [import-customers-and-devices, checkout-split-payments-and-refunds, statuses-and-automatic-messages]
keywords: [import, open repairs, tickets, deposits, migrate, csv, status mapping]
---

When you switch to RepairOS, some repairs are still on your bench. You can import them from a CSV file so you don't have to check them in again. Only repairs **still in the shop** are imported. Owners and managers can import.

# Before you start

- Import your customers first if you can. See [Import customers and devices](/help/import-customers-and-devices). Repairs for customers who aren't in RepairOS create new customers.
- Use **one row per repair**, up to 2,000 rows. Each row needs the **old ticket number** and the **problem**.

# Import

1. Open **Tickets**, then **More → Import open repairs**.
2. **Upload** the CSV file and **match the columns**.
3. **Match your statuses**: for each status in your file, choose the RepairOS status it becomes. Map finished statuses (collected, cancelled) to **Skip row**.
4. Check how dates are read. They use your shop's date format.
5. Press **Check rows** and read the dry run. It shows the ticket numbers the repairs will get.
6. Press **Import** and confirm.

Imported tickets show "Imported from previous system" with the old number in their timeline. **No messages are sent** to customers; the next real status change notifies them as usual.

# Estimates and deposits

- An estimate becomes one line, "Estimate from previous system", using your services tax rate. Check the tax on imported estimates.
- **Deposits paid before RepairOS** aren't recorded as payments, because the money was taken in your old system. They show on the ticket. At checkout, record them as **Paid before RepairOS** so the customer isn't charged twice.

# Undo

For 7 days you can undo the import in **Settings → Imports**, as long as the tickets haven't been used. Undo deletes the tickets and the customers the import created, and the next new ticket gets the first imported number again.
