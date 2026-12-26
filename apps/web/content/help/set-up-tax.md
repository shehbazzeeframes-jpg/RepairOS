---
title: "Set up tax (US / UK / PK)"
summary: "Choose whether prices include tax and set the rates for goods and services."
area: getting-started
roles: [OWNER, MANAGER]
markets: [US, GB, PK]
routes: ["/settings/tax"]
status: published
updated: 2026-12-20
order: 2
related: [build-your-price-list, reports-and-csv-export]
keywords: [tax, vat, sales tax, gst, rate, inclusive, exclusive]
---

Tax settings decide how prices are entered and shown, and which rate each sale is charged at. Only owners and managers can change them. RepairOS doesn't give tax advice; check the rates with your accountant.

# How tax works in RepairOS

- **Prices include tax** (on or off) decides whether the prices you type already contain tax. Changing it affects new prices and sales from now on. Past sales don't change.
- Each shop has **tax rates**. One rate is the default for goods (parts and accessories) and one for services (repair labour). A product or service can use a different rate.
- **Editing or archiving a rate never changes past records.** Every sale keeps the rate it was charged at.
- You can't archive the default rate or your last active rate.

# Set it up

1. Open **Settings → Tax**.
2. Turn **Prices include tax** on or off for your market (see below). RepairOS asks you to confirm.
3. Check the rates in the table. To change one, open its menu and choose **Edit**. Use up to 3 decimals, for example 8.875.
4. Use **Set as goods default** and **Set as services default** on the right rates.

# Your country

:::market US
US shops usually **add sales tax at checkout**, so leave **Prices include tax** off. Set your combined state and local rate as the default. If you don't charge tax on labour in your state, set the services default to a 0% rate. Customers see the tax as a separate line on invoices.
:::

:::market GB
UK shops usually **show prices including VAT**, so turn **Prices include tax** on. The standard rate is 20%. Invoices show "Includes VAT (20%)". If you're VAT registered, add your VAT number in **Settings → Receipts & printing** so it prints on receipts and invoices. Not registered? Set your rates to 0% and leave the VAT number empty.
:::

:::market PK
Pakistani shops usually **show prices before GST**, so leave **Prices include tax** off. Add your NTN and STRN in **Settings → Receipts & printing** so they print on invoices. Amounts in rupees are shown without decimals.
:::

# Tax-exempt items

Owners and managers can sell a custom line as **Exempt** at checkout. Front desk staff can't.

# Reports for your accountant

The **Tax summary** report shows the tax collected per rate for any period, and can be exported to CSV. See [Reports and CSV export](/help/reports-and-csv-export).
