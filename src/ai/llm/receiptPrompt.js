/**
 * Shared prompt and response mapping for LLM document readers (free chain:
 * Gemini, Groq, OpenRouter).
 *
 * The model is asked for a small, flat JSON object in MAJOR units (what is
 * printed on the paper). This module turns it into `providerResultSchema`:
 * exact integer minor units, ISO dates, confidences in [0, 1]. Nothing is
 * invented — anything that cannot be converted exactly becomes missing, and
 * missing fields are flagged for review by the document reader.
 */

import { exponentFor, isSupportedCurrency, MAX_SAFE_MINOR } from '../../lib/money.js';
import { isIsoDate } from '../../lib/dates.js';

export const RECEIPT_PROMPT = `You read one photographed or scanned receipt or invoice and return ONLY a JSON object, no prose, no markdown.

Rules:
- Copy only what is printed. If a field is not visible or not legible, use null. Never guess or estimate a value.
- Amounts are numbers in the document's currency as printed (major units, e.g. 12500.50), never strings, never negative.
- Do not add up line items to fill in a total. Do not invent amounts that are not printed.
- VAT-inclusive prices: when the receipt says prices include VAT ("Incl. VAT", "QQS bilan", "shu jumladan QQS", "в т.ч. НДС", "including VAT"), or the printed VAT is a part of the total rather than added on top, set "prices_include_tax": true. Then total is the printed grand total, tax is the printed VAT, and subtotal = total - tax (never total + tax, never subtotal = total).
- Line items: if a line shows only the line total (e.g. "2 x" with one amount, or a JAMI / Сумма column), put it in "line_total" and set unit_price = line_total / quantity. Never put a line total into unit_price.
- currency: ISO 4217 code (Uzbek "so'm", "сум", "сўм" = "UZS"). null if not identifiable.
- Dates: "YYYY-MM-DD". null if not printed.
- document_type: "receipt" (point-of-sale / cash register / card slip) or "invoice" (bill with an invoice number or payment terms).
- tax_rate_percent: e.g. 12 for 12% VAT (QQS / НДС).
- suggested_category: one short English expense category (e.g. "Office supplies", "Meals", "Fuel", "Rent", "Utilities").
- confidence: for every field you filled, how sure you are that it is exactly right, 0 to 1, keyed by the field name (document_type, vendor, customer, invoice_number, date, due_date, currency, subtotal, tax, total, line_items). Omit fields that are null.
- If the image is not a receipt or invoice, or is unreadable, return {"readable": false}.

JSON shape:
{
  "readable": true,
  "document_type": "receipt" | "invoice" | null,
  "vendor": string | null,
  "customer": string | null,
  "invoice_number": string | null,
  "date": "YYYY-MM-DD" | null,
  "due_date": "YYYY-MM-DD" | null,
  "currency": "UZS" | "USD" | ... | null,
  "subtotal": number | null,
  "tax": number | null,
  "total": number | null,
  "prices_include_tax": true | false | null,
  "line_items": [{"description": string | null, "quantity": number | null, "unit_price": number | null, "line_total": number | null, "tax_rate_percent": number | null}],
  "suggested_category": string | null,
  "confidence": {"document_type": 0.0-1.0, "vendor": 0.0-1.0, "date": 0.0-1.0, "currency": 0.0-1.0, "subtotal": 0.0-1.0, "tax": 0.0-1.0, "total": 0.0-1.0, "line_items": 0.0-1.0}
}`;

const MISSING = Object.freeze({ value: null, confidence: null });
const MAX_LINES = 200;
/** subtotal + tax may differ from total by this much (rounding on the paper). */
const TOTAL_TOLERANCE = 0.01;
/** Confidence ceiling when subtotal + tax does not add up to total. */
const MISMATCH_CONFIDENCE = 0.5;

const clean = (text, max) => {
  if (typeof text !== 'string') return null;
  const value = text.replace(/\s+/g, ' ').trim();
  return value ? value.slice(0, max) : null;
};

function confidenceOf(scores, name) {
  const raw = scores?.[name];
  // A value the model filled without a confidence is never trusted.
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
}

const found = (value, scores, name) => (value === null ? MISSING : { value, confidence: confidenceOf(scores, name) });

/** Major units -> exact integer minor units, or null if not exactly representable. */
export function toMinorUnits(amount, currency) {
  if (typeof amount === 'string') amount = Number(amount.replace(/[\s,]/g, ''));
  if (!Number.isFinite(amount) || amount < 0 || !currency) return null;
  const scaled = amount * 10 ** exponentFor(currency);
  const minor = Math.round(scaled);
  if (Math.abs(scaled - minor) > 1e-6 || minor > Number(MAX_SAFE_MINOR)) return null;
  return minor;
}

function money(amount, currency) {
  const minor = toMinorUnits(amount, currency);
  return minor === null ? null : { amount: minor, currency };
}

function quantity(value) {
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000) return null;
  return Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6 ? value : null;
}

function basisPoints(percent) {
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const bp = percent * 100;
  return Math.abs(bp - Math.round(bp)) < 1e-6 ? Math.round(bp) : null;
}

/**
 * The unit price of a line. When the model gave the line total, the unit price
 * is line_total / quantity, kept only when it divides exactly into minor units;
 * a unit price equal to the line total on a multi-quantity line is that slip.
 */
function unitPriceOf(line, currency) {
  const qty = quantity(line.quantity);
  const lineTotal = toMinorUnits(line.line_total, currency);
  const unit = toMinorUnits(line.unit_price, currency);
  const fromTotal = () => {
    if (lineTotal === null || qty === null) return null;
    const each = lineTotal / qty;
    return Number.isInteger(each) ? { amount: each, currency } : null;
  };
  if (unit === null) return fromTotal();
  if (lineTotal !== null && qty !== null && qty > 1 && unit === lineTotal) return fromTotal() ?? { amount: unit, currency };
  return { amount: unit, currency };
}

/** Pull the first JSON object out of a model reply (tolerates ```json fences). */
export function parseModelJson(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Model JSON -> ProviderResult. Returns null when the reply is not an object
 * at all (the caller treats that as a provider failure and tries the next).
 */
export function toProviderResult(reply) {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
  if (reply.readable === false) return { readable: false };
  const scores = reply.confidence && typeof reply.confidence === 'object' ? reply.confidence : {};

  const code = typeof reply.currency === 'string' ? reply.currency.trim().toUpperCase() : null;
  const currency = code && /^[A-Z]{3}$/.test(code) && isSupportedCurrency(code) ? code : null;

  const docType = ['invoice', 'receipt'].includes(reply.document_type) ? reply.document_type : null;
  const date = isIsoDate(reply.date) ? reply.date : null;
  const dueDate = isIsoDate(reply.due_date) ? reply.due_date : null;

  const tax = money(reply.tax, currency);
  const total = money(reply.total, currency);
  let subtotal = money(reply.subtotal, currency);
  let subtotalScore = confidenceOf(scores, 'subtotal');
  // VAT already inside the total: net = total - tax, whatever the model put in
  // subtotal (a common slip is subtotal = total, or total + tax).
  if (reply.prices_include_tax === true && tax && total && tax.amount > 0 && tax.amount < total.amount) {
    const net = total.amount - tax.amount;
    if (!subtotal || subtotal.amount !== net) {
      subtotal = { amount: net, currency };
      subtotalScore = Math.min(confidenceOf(scores, 'total'), confidenceOf(scores, 'tax'));
    }
  }

  const lines = [];
  for (const line of Array.isArray(reply.line_items) ? reply.line_items.slice(0, MAX_LINES) : []) {
    if (!line || typeof line !== 'object') continue;
    const item = {
      description: clean(line.description, 500),
      quantity: quantity(line.quantity),
      unitPrice: unitPriceOf(line, currency),
      taxRate: basisPoints(line.tax_rate_percent),
    };
    if (item.description !== null || item.quantity !== null || item.unitPrice !== null) lines.push(item);
  }

  const fields = {
    readable: true,
    documentType: found(docType, scores, 'document_type'),
    invoiceNumber: found(clean(reply.invoice_number, 100), scores, 'invoice_number'),
    date: found(date, scores, 'date'),
    dueDate: found(dueDate, scores, 'due_date'),
    currency: found(currency, scores, 'currency'),
    subtotal: subtotal === null ? MISSING : { value: subtotal, confidence: subtotalScore },
    tax: found(tax, scores, 'tax'),
    total: found(total, scores, 'total'),
    vendor: found(clean(reply.vendor, 200), scores, 'vendor'),
    customer: found(clean(reply.customer, 200), scores, 'customer'),
    lineItems: lines.length > 0 ? { value: lines, confidence: confidenceOf(scores, 'line_items') } : MISSING,
  };

  // subtotal + tax ≈ total: when the paper does not add up, every amount is
  // sent to review instead of being trusted.
  if (subtotal && tax && total) {
    const expected = subtotal.amount + tax.amount;
    const allowed = Math.max(1, Math.round(total.amount * TOTAL_TOLERANCE));
    if (Math.abs(expected - total.amount) > allowed) {
      for (const name of ['subtotal', 'tax', 'total']) {
        fields[name] = { ...fields[name], confidence: Math.min(fields[name].confidence, MISMATCH_CONFIDENCE) };
      }
    }
  }

  return fields;
}

/** The model's category hint, kept apart from the strict extracted fields. */
export function suggestedCategoryOf(reply) {
  return clean(reply?.suggested_category, 80);
}
