---
title: "Purchase orders"
summary: "Order parts from suppliers, receive deliveries and reorder low stock in a few clicks."
area: inventory
roles: [OWNER, MANAGER, FRONT_DESK]
markets: [all]
routes: ["/inventory/purchase-orders", "/inventory/purchase-orders/new", "/inventory/purchase-orders/[id]", "/inventory/purchase-orders/[id]/edit", "/inventory/purchase-orders/[id]/receive", "/inventory/suppliers", "/inventory/suppliers/[id]"]
status: published
updated: 2026-12-20
order: 2
related: [products-stock-and-stock-takes, barcode-scanners, reports-and-csv-export]
keywords: [purchase order, po, supplier, order, receive, delivery, reorder, low stock]
---

A purchase order (PO) records what you ordered from a supplier. When the delivery arrives, receiving it adds the stock and updates the average cost.

Owners and managers create and manage POs. Front desk staff can receive deliveries against an order that has been placed, without seeing costs.

# Add a supplier

Open **Inventory → Suppliers** and press **New supplier**. Add the name and contact details.

# Create a purchase order

1. Open **Inventory → Purchase orders** and press **New purchase order**.
2. Choose the supplier and add products with quantities and costs. An order can have up to 200 lines.
3. Press **Save draft** to keep working on it, or **Save and mark as ordered** when you've sent it to the supplier.

After it's ordered, you can still add lines and change quantities, but not the supplier. You can print the PO to send it.

# Reorder low stock

Press **From low stock** on the purchase orders page. RepairOS groups the products at or below their reorder point by supplier and creates one draft PO per supplier. Check the quantities, then mark them as ordered.

# Receive a delivery

1. Open the PO and press **Receive delivery**.
2. Enter or scan the quantities that arrived.
3. Press **Confirm receipt**.

Received items are added to stock. If part of the order is still to come, the PO shows as **Partly received** until the rest arrives. Owners and managers can close an order short if the rest won't come.

After receiving, you can print product labels for the received items.
