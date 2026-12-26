-- Post-run correctness checks for the load-test database (loadtest/checks.sh runs this as the owner role, so RLS
-- does not hide rows). Every "problems" column must be 0 after a run; notification lag is reported, not judged here.
\pset footer off

\echo '1. Stock integrity (SL2): rows where the movement ledger does not add up to stock_levels.onHand'
SELECT count(*) AS problems FROM app_stock_integrity_check_all();

\echo '2. Invoices: lines add up to the total, SALE payments to paidMinor, refunds to refunded/credited, balance due'
SELECT count(*) AS invoices,
       count(*) FILTER (WHERE i."totalMinor" <> coalesce(l.total, 0)) AS lines_vs_total_problems,
       count(*) FILTER (WHERE i."paidMinor" <> coalesce(p.paid, 0)) AS payments_vs_paid_problems,
       count(*) FILTER (WHERE i."refundedMinor" <> coalesce(r.paid_out, 0) OR i."creditedMinor" <> coalesce(r.total, 0)) AS refunds_problems,
       count(*) FILTER (WHERE i."balanceDueMinor" <> greatest(0, i."totalMinor" - i."depositsAppliedMinor" - i."paidMinor" - i."creditedMinor")) AS balance_problems
FROM invoices i
LEFT JOIN LATERAL (SELECT sum("totalMinor") AS total FROM invoice_lines WHERE "invoiceId" = i.id) l ON true
LEFT JOIN LATERAL (SELECT sum("amountMinor") AS paid FROM payments WHERE "invoiceId" = i.id AND kind = 'SALE') p ON true
LEFT JOIN LATERAL (SELECT sum("paidOutMinor") AS paid_out, sum("totalMinor") AS total FROM refunds WHERE "invoiceId" = i.id AND kind = 'INVOICE') r ON true;

\echo '3. Refund payments: each refund''s REFUND payments pay out exactly paidOutMinor'
SELECT count(*) AS refunds,
       count(*) FILTER (WHERE r."paidOutMinor" <> -coalesce(p.amount, 0)) AS problems
FROM refunds r
LEFT JOIN LATERAL (SELECT sum("amountMinor") AS amount FROM payments WHERE "refundId" = r.id AND kind = 'REFUND') p ON true;

\echo '4. Numbering: duplicate or missing invoice / ticket numbers per shop (gapless sequences)'
SELECT 'invoices' AS what, count(*) AS shops_with_problems FROM (
  SELECT "shopId" FROM invoices GROUP BY "shopId" HAVING count(*) <> count(DISTINCT number) OR max(number) - min(number) + 1 <> count(*)) x
UNION ALL
SELECT 'tickets', count(*) FROM (
  SELECT "shopId" FROM tickets GROUP BY "shopId" HAVING count(*) <> count(DISTINCT number)) y;

\echo '5. Notification outbox: pending rows and processing lag (story: within 2 min)'
SELECT count(*) AS rows,
       count(*) FILTER (WHERE "processedAt" IS NULL) AS pending,
       count(*) FILTER (WHERE "processedAt" IS NULL AND "createdAt" < now() AT TIME ZONE 'UTC' - interval '2 minutes') AS pending_over_2min,
       round(extract(epoch FROM percentile_cont(0.95) WITHIN GROUP (ORDER BY "processedAt" - "createdAt"))::numeric, 2) AS p95_lag_s,
       round(extract(epoch FROM max("processedAt" - "createdAt"))::numeric, 2) AS max_lag_s,
       count(*) FILTER (WHERE "lastError" IS NOT NULL) AS with_error
FROM notification_outbox;
