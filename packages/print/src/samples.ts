import type { DeviceLabelInput, IntakeReceiptInput, LabelSize, ReceiptPaper } from './types';

/**
 * Fictional sample data (US / UK / PK) used by the tests, the sample PNGs in docs/screens/sprint3/print-samples/
 * and as a fixture for the API and web print previews. Names, numbers and addresses are made up.
 */

const usReceipt: IntakeReceiptInput = {
  shop: {
    name: 'Lone Star Device Repair',
    addressLines: ['2401 S Lamar Blvd, Suite 104', 'Austin, TX 78704'],
    phone: '(512) 555-0147',
    email: 'hello@lonestardevice.example',
    website: 'lonestardevice.example',
    taxId: null,
    locale: 'en-US',
    currency: 'USD',
    timeZone: 'America/Chicago',
    country: 'US',
  },
  ticket: {
    number: '1042',
    createdAt: '2026-12-09T15:42:00Z',
    dueAt: '2026-12-11T23:00:00Z',
    takenBy: 'Maria G.',
    priority: null,
    statusUrl: 'https://app.repairos.example/s/k7Qm2xLw9PzR4tVb8NcYdE',
    statusQrCode: true,
  },
  customer: { name: 'Jordan Ellis', phone: '(512) 555-0198', email: 'jordan.ellis@example.com' },
  device: { name: 'Apple iPhone 14 Pro', type: 'Phone', color: 'Deep Purple', imei: '356789104523781', passcode: 'on_file' },
  issues: ['Cracked screen after a drop; lower-left corner does not respond to touch', 'Battery drains fast (battery health 79%)'],
  checklist: [
    { label: 'Powers on', result: 'pass' },
    { label: 'Display & touch', result: 'fail', note: 'Dead zone lower-left' },
    { label: 'Front camera', result: 'pass' },
    { label: 'Rear cameras', result: 'pass' },
    { label: 'Face ID', result: 'pass' },
    { label: 'Speakers & microphone', result: 'pass' },
    { label: 'Charging port', result: 'pass' },
    { label: 'Buttons & switches', result: 'pass' },
    { label: 'Wi-Fi & Bluetooth', result: 'untested' },
    { label: 'Cellular signal', result: 'untested' },
  ],
  accessories: ['Clear MagSafe case'],
  conditionNotes: 'Front glass shattered. Small chip on top-right frame edge. Back glass intact.',
  quote: {
    kind: 'estimate',
    lines: [
      { description: 'Screen assembly (OLED)', detail: 'Premium replacement part · 90-day warranty', quantity: 1, unitPrice: 22900, amount: 22900 },
      { description: 'Battery replacement', detail: 'Includes new adhesive seal', quantity: 1, unitPrice: 8900, amount: 8900 },
      { description: 'Labor', quantity: 1, unitPrice: 4500, amount: 4500 },
    ],
    subtotal: 36300,
    taxes: [{ label: 'Sales tax 8.25% (parts)', amount: 2624 }],
    total: 38924,
    deposit: 5000,
    balanceDue: 33924,
    note: 'We will call you for approval before any work beyond this estimate.',
  },
  terms: [
    'Diagnosis is free. Estimates are valid for 14 days; we contact you for approval before any extra work or cost.',
    'Repairs carry a 90-day warranty on parts and labor. The warranty does not cover new physical or liquid damage.',
    'We are not responsible for data loss. Please back up your device before repair. Water-damaged devices may fail after repair.',
    'Devices not collected within 60 days of the ready notice may be recycled to cover costs, as permitted by Texas law.',
  ].join('\n\n'),
  termsVersion: 2,
  signature: { name: 'Jordan Ellis', signedAt: '2026-12-09T15:46:00Z' },
  footer: 'Thank you for choosing Lone Star Device Repair · Open Mon–Sat 10am–7pm',
};

const ukReceipt: IntakeReceiptInput = {
  shop: {
    name: 'Camden Gadget Repair Ltd',
    addressLines: ['14 Parkway', 'London NW1 7AA'],
    phone: '020 7946 0321',
    email: 'repairs@camdengadget.example',
    taxId: { label: 'VAT No.', value: 'GB 123 4567 89' },
    locale: 'en-GB',
    currency: 'GBP',
    timeZone: 'Europe/London',
    country: 'GB',
  },
  ticket: {
    number: '2318',
    createdAt: '2026-12-09T10:05:00Z',
    dueAt: '2026-12-12T17:00:00Z',
    takenBy: 'Tom R.',
    priority: null,
    statusUrl: 'https://app.repairos.example/s/Qm7nT2xVb9LpR4cYd8EwZa',
    statusQrCode: true,
  },
  customer: { name: 'Priya Shah', phone: '07700 900123', email: 'priya.shah@example.co.uk' },
  device: { name: 'Apple MacBook Air 13" (M1, 2020)', type: 'Laptop', color: 'Space Grey', serial: 'C02FK3ABQ6L4', passcode: 'not_provided' },
  issues: ['Battery will not hold charge; shuts down at about 30%', 'Trackpad click feels stiff'],
  checklist: [
    { label: 'Powers on', result: 'pass' },
    { label: 'Display', result: 'pass' },
    { label: 'Keyboard', result: 'pass' },
    { label: 'Trackpad', result: 'fail', note: 'Click stiff on the left side' },
    { label: 'Battery', result: 'fail', note: 'Cycle count 1,214 · Service recommended' },
    { label: 'Charging (USB-C)', result: 'pass' },
    { label: 'Webcam', result: 'untested' },
    { label: 'Speakers', result: 'pass' },
  ],
  accessories: ['USB-C charger (30 W)', 'Laptop sleeve'],
  conditionNotes: 'Light scuffs on the lid. One rubber foot missing.',
  quote: {
    kind: 'quote',
    lines: [
      { description: 'Battery replacement', detail: 'Genuine-spec cell · 6-month warranty', quantity: 1, unitPrice: 12900, amount: 12900 },
      { description: 'Trackpad clean and adjustment', quantity: 1, unitPrice: 2000, amount: 2000 },
    ],
    subtotal: 14900,
    taxes: [{ label: 'VAT 20%', amount: 2483, included: true }],
    total: 14900,
    balanceDue: 14900,
  },
  terms: [
    'All prices include VAT at 20%. Quotes are valid for 30 days.',
    'Repairs are guaranteed for 6 months on parts and labour. This does not affect your statutory rights under the Consumer Rights Act 2015.',
    'Please back up your data; we are not liable for data loss. We will contact you before any work not shown above.',
    'Items not collected within 90 days of our "ready" notice may be disposed of, after two reminders.',
  ].join('\n\n'),
  termsVersion: 1,
  signature: { name: 'Priya Shah', signedAt: '2026-12-09T10:09:00Z' },
  footer: 'Camden Gadget Repair Ltd · Registered in England and Wales No. 01234567',
};

const pkReceipt: IntakeReceiptInput = {
  shop: {
    name: 'Al-Madina Mobile Clinic',
    addressLines: ['Shop 12, Hafeez Centre, Gulberg III', 'Lahore 54660'],
    phone: '042 3578 1234',
    taxId: { label: 'NTN', value: '1234567-8' },
    locale: 'en-PK',
    currency: 'PKR',
    timeZone: 'Asia/Karachi',
    country: 'PK',
  },
  ticket: {
    number: '587',
    createdAt: '2026-12-09T13:20:00Z',
    dueAt: '2026-12-10T12:00:00Z',
    takenBy: 'Bilal',
    priority: 'Urgent',
    statusUrl: 'https://app.repairos.example/s/Lp4cYd8EwZaQm7nT2xVb9R',
    statusQrCode: true,
  },
  customer: { name: 'Ahmed Raza', phone: '0321 4567890' },
  device: { name: 'Samsung Galaxy A54 5G', type: 'Phone', color: 'Awesome Graphite', imei: '352781116042395', passcode: 'on_file' },
  issues: ['Screen cracked, green lines on display', 'Charging port loose'],
  checklist: [
    { label: 'Powers on', result: 'pass' },
    { label: 'Display & touch', result: 'fail' },
    { label: 'Cameras', result: 'pass' },
    { label: 'Charging port', result: 'fail' },
    { label: 'Speaker & mic', result: 'pass' },
    { label: 'SIM & signal', result: 'untested' },
  ],
  accessories: ['Back cover'],
  conditionNotes: null,
  quote: {
    kind: 'estimate',
    lines: [
      { description: 'Screen replacement (original)', quantity: 1, unitPrice: 1850000, amount: 1850000 },
      { description: 'Charging port repair', quantity: 1, unitPrice: 250000, amount: 250000 },
    ],
    subtotal: 2100000,
    taxes: [
      { label: 'GST 18% (parts)', amount: 333000 },
      { label: 'Punjab sales tax 16% (services)', amount: 40000 },
    ],
    total: 2473000,
    deposit: 500000,
    balanceDue: 1973000,
  },
  terms: [
    'Collect your phone within 30 days. After that the shop is not responsible for it.',
    'No warranty on water-damaged phones. Screens carry a 15-day warranty against defects (not breakage).',
    'Please back up your data. The shop is not responsible for data loss.',
  ].join('\n\n'),
  termsVersion: 3,
  signature: { name: 'Ahmed Raza' },
  footer: 'Shukriya! Thank you for your visit.',
};

/** A walk-in with no quote or estimate yet: "Quote to follow" (PR1.3). */
const usQuoteToFollow: IntakeReceiptInput = {
  ...usReceipt,
  ticket: { ...usReceipt.ticket, number: '1043', priority: 'Urgent' },
  checklist: usReceipt.checklist.slice(0, 4),
  conditionNotes: null,
  quote: null,
  quoteToFollow: true,
};

export const SAMPLE_RECEIPTS: { id: string; paper: ReceiptPaper; input: IntakeReceiptInput }[] = [
  { id: 'us-receipt-letter', paper: 'letter', input: usReceipt },
  { id: 'uk-receipt-a4', paper: 'a4', input: ukReceipt },
  { id: 'pk-receipt-80mm', paper: 'thermal-80mm', input: pkReceipt },
  { id: 'us-receipt-80mm-quote-to-follow', paper: 'thermal-80mm', input: usQuoteToFollow },
];

export const SAMPLE_LABELS: { id: string; size: LabelSize; input: DeviceLabelInput }[] = [
  {
    id: 'us-label-2x1in',
    size: '2x1in',
    input: {
      shop: { name: usReceipt.shop.name, locale: 'en-US', timeZone: 'America/Chicago' },
      ticketNumber: '1042',
      customerName: 'Jordan Ellis',
      customerPhone: '(512) 555-0198',
      deviceName: 'Apple iPhone 14 Pro · Deep Purple',
      issue: 'Cracked screen; battery',
      dueAt: '2026-12-11T23:00:00Z',
      passcodeOnFile: true,
    },
  },
  {
    id: 'uk-label-2x1in',
    size: '2x1in',
    input: {
      shop: { name: ukReceipt.shop.name, locale: 'en-GB', timeZone: 'Europe/London' },
      ticketNumber: '2318',
      customerName: 'Priya Shah',
      deviceName: 'Apple MacBook Air 13" (M1, 2020)',
      dueAt: '2026-12-12T17:00:00Z',
    },
  },
  {
    id: 'pk-label-57x32mm',
    size: '57x32mm',
    input: {
      shop: { name: pkReceipt.shop.name, locale: 'en-PK', timeZone: 'Asia/Karachi' },
      ticketNumber: '587',
      customerName: 'Ahmed Raza',
      customerPhone: '0321 4567890',
      deviceName: 'Samsung Galaxy A54 5G',
      issue: 'Screen cracked, green lines · charging port loose',
      dueAt: '2026-12-10T12:00:00Z',
      passcodeOnFile: true,
      priority: 'Urgent',
    },
  },
];
