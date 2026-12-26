---
title: "Check in a device"
summary: "Create a ticket for a repair in under a minute, using only the keyboard if you like."
area: tickets
roles: [FRONT_DESK, MANAGER, OWNER]
markets: [all]
routes: ["/tickets/new"]
video:
  provider: none
  title: "Check in a device"
  durationSec: 90
status: published
updated: 2026-12-20
order: 1
related: [statuses-and-automatic-messages, printing-receipts-and-labels, barcode-scanners]
keywords: [new ticket, check in, intake, device, imei, passcode, pattern, checklist, accessories, due date]
---

Check-in is one page with six sections. Only the first three are required. Press `N` anywhere (or **New ticket**) to start.

# 1. Customer

Type a name, phone number or email in **Find customer** and press `Enter` on the right person. You can also scan or type a full IMEI or serial number: RepairOS finds the customer and the device in one go.

Not there? Choose **New customer “…”** at the bottom of the list. Enter a first name and a phone number or an email. If someone with the same phone or email already exists, RepairOS shows them so you don't create a duplicate.

Marketing consent is never ticked for you. Only switch it on if the customer agreed.

# 2. Device

The customer's devices are listed with the most recent first. Press `Enter` to use the highlighted one, or `D` for a new device.

For a new device, start typing the model (for example "iph 13") and pick it; the brand and type fill in. Add the IMEI or serial, then the lock:

- **PIN** or **Password**: type it in.
- **Pattern**: draw it, or use the keys `1` to `9` for the dots.

Passcodes are encrypted. Staff see them only on an open ticket, and they're deleted when the repair is closed (you can change this in **Settings → Tickets**).

If the device already has an open ticket, you'll see a warning. You can still check it in, for example for a second fault.

# 3. Issues

Type in **Find an issue** to filter, for example "scr" for Screen cracked, and press `Enter` to add it. Add as many as apply, or describe the problem in the customer's words. One of the two is required.

# 4. Condition (optional)

Open **Pre-repair checklist** to record what works before you start. Use `P` (pass), `F` (fail) and `U` (untested) to move down the list quickly, or **All pass**.

# 5. Accessories left (optional)

Pick what the customer left with the device, such as a case or SIM tray.

# 6. Quote, due date and technician

Add a price from the price list or an estimate, check the due date (counted in open days from your business hours), set the priority and choose a technician, or leave it unassigned.

# Create the ticket

Press `Ctrl` + `Enter` (`⌘` + `Enter` on a Mac) from anywhere on the page, or **Create ticket**. If something is missing, RepairOS tells you what and moves you to it.

After creating, you can print the intake receipt or a device label, or check in another device for the same customer.

:::note
Drafts are kept on this computer for 24 hours, without the passcode. If you leave the page by accident, your check-in is restored when you come back.
:::

# Shortcuts

| Key | Does |
|---|---|
| `N` | New ticket |
| `/` | Back to Find customer |
| `Enter` | Choose and go on |
| `Ctrl` / `⌘` + `Enter` | Create ticket |
| `Esc` | Close or cancel |
