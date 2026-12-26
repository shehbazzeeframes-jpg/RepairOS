---
title: "Printing receipts and labels"
summary: "Set up a thermal or full-page printer, and fix a printer that's offline, prints blank or uses the wrong paper size."
area: printing
roles: []
markets: [all]
routes: ["/settings/printing", "/print/tickets/[id]/[document]"]
status: published
updated: 2026-12-20
order: 1
related: [barcode-scanners, check-in-a-device, checkout-split-payments-and-refunds]
keywords: [print, printer, receipt, thermal, 80mm, label, a4, letter, blank, offline, paper size, zebra, dymo]
---

RepairOS prints through your browser, so any printer your computer can use works. There's nothing to install. You can print:

- **Intake receipts** on 80 mm thermal paper or a full page (A4 or Letter).
- **Device labels** (57 × 32 mm or 2 × 1 in) to stick on the device.
- **Invoices and receipts** after a sale, **product labels**, **purchase orders** and the register **Z-report**.

# Set up printing

Owners and managers open **Settings → Receipts & printing**:

1. Upload your **logo** (PNG, JPEG or WebP, up to 2 MB). It prints in grey on thermal receipts.
2. Review your **repair terms**. The sample terms are a starting point only; check them with your adviser, then **Publish new version**.
3. Choose your **full-page paper** (A4 or Letter), the **default receipt** (thermal or full page) and the **label size**.
4. Choose what opens after check-in: nothing (fastest), the intake receipt or a device label.
5. Use **Preview receipt** and **Preview label** to check, then **Save changes**.

# Print from a ticket

Open the ticket's **Print** menu (or press `P`) and choose **Intake receipt** or **Device label**. A preview opens in a new tab and the browser's print dialog opens on its own. Choose your printer and print.

The format you last used on this computer is remembered.

# Set up a thermal printer

1. Install the driver from the printer's maker and print a test page from your computer's printer settings.
2. In the driver, set the paper to **80 mm** (sometimes called 80 × 297 mm or "roll paper").
3. In the browser's print dialog, choose the thermal printer, set **Margins** to **None** or **Minimum**, set **Scale** to **100%** and turn off **Headers and footers**.

Chrome and Edge remember these settings for the next print.

# Troubleshooting

:::details The printer is offline
- Check the printer is on, has paper and the cover is closed.
- USB: unplug and plug it back in, then try again.
- Network or Wi-Fi: print a test page from the printer itself, and check the computer is on the same network.
- On Windows, open **Printers & scanners**, choose the printer and turn off **Use printer offline**.
- Still offline? Restart the printer, then the computer. You can print a full-page receipt on another printer meanwhile: in the ticket's **Print** menu choose **Intake receipt (choose format)…** and pick **Full page**.
:::

:::details It prints a blank page
- Thermal paper only prints on one side. Turn the roll over so the shiny side faces the print head.
- Check that **Background graphics** isn't needed: receipts print without it, but turning it on does no harm.
- Print a test page from the printer's settings. If that's blank too, the problem is the printer or the paper, not RepairOS.
:::

:::details The paper size is wrong, or the receipt is tiny
- In the print dialog, set **Scale** to **100%** (not "Fit to page") and **Margins** to **None**.
- Set the paper size in the printer driver to 80 mm roll paper.
- If a full page prints instead of a receipt, choose **Thermal 80 mm** on the preview page, or change the **default receipt** in **Settings → Receipts & printing**.
- A4 shops printing on Letter paper (or the other way round): change **Full-page paper** in the same settings.
:::

:::details The print dialog doesn't open
Your browser may have blocked the new tab. Allow pop-ups for RepairOS, or use **Print again** on the preview page.
:::
