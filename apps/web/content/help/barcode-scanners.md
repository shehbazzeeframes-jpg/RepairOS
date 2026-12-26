---
title: "Barcode scanners"
summary: "Scan ticket labels, products and IMEIs with a USB or Bluetooth scanner."
area: printing
roles: []
markets: [all]
routes: []
status: published
updated: 2026-12-20
order: 2
related: [printing-receipts-and-labels, products-stock-and-stock-takes, check-in-a-device]
keywords: [barcode, scanner, scan, usb, bluetooth, label, imei, sku]
---

Any barcode scanner that works like a keyboard (most USB and Bluetooth scanners do) works with RepairOS. There's nothing to install. The scanner must send **Enter** after each scan; that's the default on most models.

# Test your scanner

Open a text editor, scan a barcode and check that the number appears followed by a new line. If it doesn't add a new line, scan the "Add Enter suffix" (or "CR suffix") code in your scanner's manual.

# What a scan does

**Anywhere in the app**, with no text field selected:

- Scan a **ticket label** to open that ticket.
- If no ticket matches, the search opens with what you scanned.

**In a text field**, the scan types into the field like a keyboard:

- **Find customer** on check-in: scan an IMEI or serial to find the customer and their device.
- **Sales**: scan a product barcode to add it to the sale, or a ticket label to add the ticket.
- **Stock take** and **Receive delivery**: scan products to count them.

Scans are ignored while a dialog or menu is open.

# Print labels to scan

- **Device labels** from a ticket's **Print** menu carry the ticket number as a barcode.
- **Product labels** come from the product page or after receiving stock. See [Printing receipts and labels](/help/printing-receipts-and-labels).

# Troubleshooting

- **Nothing happens:** click on an empty part of the page first, so no text field is selected, then scan again.
- **Wrong characters:** set the scanner's keyboard language to match your computer (US or UK keyboard).
- **Only part of the code arrives:** move the scanner closer to the computer (Bluetooth), or use the USB cable.
