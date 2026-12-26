---
title: "Statuses and automatic messages"
summary: "Move tickets through your repair steps and choose which steps message the customer."
area: tickets
roles: []
markets: [all]
routes: ["/tickets/[id]", "/tickets", "/settings/statuses"]
status: published
updated: 2026-12-20
order: 2
related: [messaging-email-sms-and-whatsapp, status-page-and-quote-approval, check-in-a-device]
keywords: [status, ready, collected, cancel, reopen, notify, message, waiting, parts]
---

Every ticket has a status, such as Received, In repair, Waiting for parts or Ready for pickup. Each status belongs to one of four categories, which decide where the ticket shows up: **In progress**, **Waiting**, **Ready** and **Closed**.

# Change a ticket's status

On the ticket page, open the status menu and pick the new status. Statuses that message the customer say so in the menu ("Notifies customer").

- **Front desk and technicians** can move a ticket between in-progress, waiting and ready statuses.
- **Collect** (when the customer picks the device up) is only possible from a ready status. Owners, managers and front desk can collect, cancel and reopen; technicians can't.
- **Cancel** asks for a reason.
- A closed ticket can be **reopened within 7 days**.

# Automatic messages

When a ticket moves into a status with **Notify customer** on, RepairOS sends the customer that status's message, with a link to their status page. Messages sent between 21:00 and 08:00 wait until 08:00.

To stop messages for one ticket, switch **Customer updates** off in the ticket header. To send something now, use **Send update** (`U`).

See [Messaging: email, SMS and WhatsApp](/help/messaging-email-sms-and-whatsapp) for channels and templates.

# Edit your statuses

Owners and managers can change the statuses in **Settings → Ticket statuses**:

- Rename, recolour or reorder them (drag, or use **Move up** and **Move down**).
- Turn **Notify customer** on or off, or require a note when a ticket moves in.
- Add up to 20 statuses.

Statuses can't be deleted. **Hide** one to stop using it; tickets already in it stay there. System statuses, such as Collected and Cancelled, keep their category.
