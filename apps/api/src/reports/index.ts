/** Plain report functions for other modules (dashboard): each takes `reportDb(tx)` inside a `reportTx` snapshot. */
export { loadReportShop, reportDb, type ReportDb, type ReportShop } from './report-db';
export { salesSummary } from './sales-report';
export { paymentsByMethod, taxSummary } from './payments-tax-report';
export { salesByItem, staffSales } from './items-staff-report';
export { moneyOwed, refundsPage, refundsTotals } from './refunds-owed-report';
export { techniciansReport, ticketsReport, turnaroundFigures } from './repair-report';
export { inventoryValue, lowStock, registerSessions, registerVarianceTotals } from './stock-cash-report';
