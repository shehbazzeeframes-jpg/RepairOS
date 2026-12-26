---
title: "Opening and closing the register"
summary: "Start the day with a float, pay cash in and out, and count the drawer at closing."
area: sales
roles: [FRONT_DESK, MANAGER, OWNER]
markets: [all]
routes: ["/sales/register", "/sales/register/sessions/[id]", "/settings/sales"]
status: published
updated: 2026-12-20
order: 2
related: [checkout-split-payments-and-refunds, reports-and-csv-export]
keywords: [register, till, drawer, float, cash, open, close, count, z-report, x-report, over, short, pay in, pay out]
---

A register session runs from the moment you open the drawer with a float until you count it at the end of the day. Every cash payment, refund, pay-in and pay-out is recorded against it.

# Choose this computer's register

The first time you take money on a computer, RepairOS asks **Which register is this computer?** Choose the one at this counter. Owners and managers add registers in **Settings → Sales & registers**.

# Open the register

1. Press **Open register** in the register bar on the Sales page.
2. Check the **Opening float**. It starts with what was left in the drawer at the last close. To count by notes and coins, open **Count by notes and coins**.
3. Press **Open register**.

# Pay in and pay out

Use **Pay in** (for example change from the bank) and **Pay out** (a bank deposit, a supplier paid in cash, a shop expense) with a reason. Each one is recorded on the session.

# Close the register

1. Press **Close** in the register bar.
2. Count the cash in the drawer and enter **Counted cash**. You can also enter your card terminal's batch total.
3. Press **Check count**. RepairOS shows the expected cash, what you counted and whether the drawer is over or short.
4. If it's out by more than your shop's limit, add a note to say what happened. You can **Recount** first; every count is saved.
5. Enter what you're leaving in the drawer for tomorrow. RepairOS shows the cash to remove.
6. Press **Close register** and print the **Z-report**.

:::note
Front desk staff don't see the expected cash until they've entered their count. Counting first keeps the count honest. Owners and managers see the expected cash all day.
:::

# Session history

Owners and managers see every session, its counts and over/short on **Sales → Register**, and in the **Register sessions** report. Front desk staff see their own activity and the sessions they closed.
