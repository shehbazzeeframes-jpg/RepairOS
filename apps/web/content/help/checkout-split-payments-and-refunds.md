---
title: "Checkout, split payments and refunds"
summary: "Sell repairs and accessories, take deposits, split a payment across methods, and refund."
area: sales
roles: [FRONT_DESK, MANAGER, OWNER]
markets: [all]
routes: ["/sales", "/pos", "/sales/invoices", "/sales/invoices/[id]", "/sales/credit-notes/[id]"]
status: published
updated: 2026-12-20
order: 1
related: [opening-and-closing-the-register, printing-receipts-and-labels, reports-and-csv-export]
keywords: [checkout, pos, sale, payment, cash, card, split, deposit, refund, credit note, void, invoice, discount]
---

**Sales** is where you take money: for finished repairs, for accessories, or both in one sale. The register must be open to take a payment; see [Opening and closing the register](/help/opening-and-closing-the-register).

# Make a sale

1. Open **Sales**.
2. Scan or search for products and services to add them. Scan a ticket label, or type a ticket number, to add a repair that's ready. Up to 5 tickets fit in one sale.
3. Add the customer (`C`), or leave it as a walk-in customer. Ticket sales use the ticket's customer.
4. Check the total and press **Take payment** (`Ctrl` / `⌘` + `Enter`).

A ticket can only be added when it's in a ready status and has lines on its quote.

# Take the payment

Choose how the customer pays:

- **Cash**: enter the amount received, or press a quick amount. RepairOS shows the change to give.
- **Card**: charge the card on your card terminal first, then record the amount here. The last 4 digits are optional.
- **Other** methods your shop has set up, such as bank transfer or a mobile wallet, with an optional reference.

To **split a payment**, add one payment for part of the amount, then another for the rest, for example $50.00 cash and the rest by card. **Complete sale** is enabled when nothing is left to pay.

After the sale you can print the receipt or a full-page invoice, or email it.

# Deposits

On a ticket, **Take deposit** records money paid before the repair is done. Deposits are taken off the amount to pay at checkout. If the deposits are more than the final total, RepairOS tells you how much to give back.

# Discounts

Owners and managers can change a line's price, give a line discount or an order discount (`D`), with a reason.

# Refunds

Invoices are never edited. A refund is a new record, a **credit note**, linked to the invoice.

1. Open the invoice in **Sales → Invoices** and press **Refund**.
2. Choose the items and quantities, or a part of a price. Tick **Return to stock** for items going back on the shelf.
3. Choose a reason, then how the money goes back. RepairOS suggests the original payment methods.
4. Press **Refund**.

Owners and managers can refund. Front desk staff can **void** an invoice they made in the last 10 minutes, while the register session is still open.

# Money owed

Owners and managers can issue an invoice with a balance still to pay, for example for a business customer. Take the rest later from the invoice with **Take payment**. The **Money owed** report lists every open balance.
