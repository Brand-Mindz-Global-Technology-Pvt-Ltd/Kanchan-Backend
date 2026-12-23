import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import type { Order } from '../types/order.types.ts';

const GREEN = '#06452E';
const PALE_GREEN = '#F1F7EF';
const BORDER = '#D7E5D5';
const MUTED = '#5D6E63';
const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const LEFT = 42;
const RIGHT = 42;
const CONTENT_WIDTH = PAGE_WIDTH - LEFT - RIGHT;

export class InvoiceUnavailableError extends Error {
  readonly code = 'INVOICE_UNAVAILABLE';
}

export function assertInvoiceEligible(order: Order): void {
  if (order.orderStatus === 'cancelled' || order.orderStatus === 'payment_failed') {
    throw new InvoiceUnavailableError('Invoice is unavailable for this order.');
  }

  if (order.paymentStatus === 'failed' || order.paymentStatus === 'refunded') {
    throw new InvoiceUnavailableError('Invoice is unavailable for this payment.');
  }

  if (order.paymentMethod === 'online' && order.paymentStatus !== 'paid') {
    throw new InvoiceUnavailableError('Invoice is available after online payment is confirmed.');
  }

  if (order.paymentMethod !== 'cod' && order.paymentMethod !== 'online') {
    throw new InvoiceUnavailableError('Invoice is unavailable for this payment method.');
  }
}

function assetPath(fileName: string): string {
  return path.resolve(process.cwd(), 'assets', fileName);
}

function money(value: number): string {
  return `\u20B9${Number(value || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function addressLines(order: Order): string[] {
  const address = order.deliveryAddress || {};
  const lines = [
    clean(address.flatBuilding),
    clean(address.streetColony),
    clean(address.landmark) ? `Landmark: ${clean(address.landmark)}` : '',

    clean(address.pincode) ? `Pincode: ${clean(address.pincode)}` : '',
  ].filter(Boolean);

  return lines.length > 0 ? lines : [clean(order.customerAddress) || 'Address not available'];
}

function drawFooter(doc: PDFKit.PDFDocument, pageNumber: number): void {
  doc.save();
  const previousBottomMargin = doc.page.margins.bottom;
  const previousY = doc.y;
  doc.page.margins.bottom = 0;
  doc.font('NotoSans-Regular').fontSize(8).fillColor(MUTED);
  doc.text('Thank you for shopping with Kanchan Garden!', LEFT, PAGE_HEIGHT - 48, {
    width: CONTENT_WIDTH / 2,
    height: 12,
    lineBreak: false,
  });
  doc.text(`Page ${pageNumber}`, LEFT + CONTENT_WIDTH / 2, PAGE_HEIGHT - 48, {
    width: CONTENT_WIDTH / 2,
    height: 12,
    align: 'right',
    lineBreak: false,
  });
  doc.page.margins.bottom = previousBottomMargin;
  doc.restore();
}
function drawTableHeader(doc: PDFKit.PDFDocument): void {
  const y = doc.y;
  doc.save();
  doc.roundedRect(LEFT, y, CONTENT_WIDTH, 24, 4).fill(PALE_GREEN);
  doc.font('NotoSans-Bold').fontSize(8.5).fillColor(GREEN);
  doc.text('#', LEFT + 8, y + 7, { width: 18 });
  doc.text('Product', LEFT + 28, y + 7, { width: 190 });
  doc.text('Qty', LEFT + 225, y + 7, { width: 30, align: 'right' });
  doc.text('Unit price', LEFT + 265, y + 7, { width: 72, align: 'right' });
  doc.text('Discount', LEFT + 345, y + 7, { width: 72, align: 'right' });
  doc.text('Total', LEFT + 425, y + 7, { width: 72, align: 'right' });
  doc.restore();
  doc.y = y + 30;
}

export async function generateInvoicePdf(order: Order): Promise<Buffer> {
  assertInvoiceEligible(order);

  const logo = assetPath('kanchan-logo.png');
  const regularFont = assetPath('NotoSans-Regular.ttf');
  const boldFont = assetPath('NotoSans-Bold.ttf');
  if (!fs.existsSync(logo) || !fs.existsSync(regularFont) || !fs.existsSync(boldFont)) {
    throw new Error('Invoice assets are unavailable on the server.');
  }

  const doc = new PDFDocument({
    size: 'A4',
    margin: LEFT,
    bufferPages: true,
    info: {
      Title: `Kanchan Garden Invoice INV-${order.orderNumber}`,
      Author: 'Kanchan Garden',
      Subject: 'Order invoice',
    },
  });
  doc.registerFont('NotoSans-Regular', regularFont);
  doc.registerFont('NotoSans-Bold', boldFont);

  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));


  doc.font('NotoSans-Regular').fillColor(GREEN);
  if (fs.existsSync(logo)) {
    doc.image(logo, LEFT, 38, { fit: [105, 58], valign: 'center' });
  }
  doc.font('NotoSans-Bold').fontSize(21).text('Kanchan Garden', LEFT + 120, 47);
  doc.font('NotoSans-Regular').fontSize(8.5).fillColor(MUTED)
    .text('+91 8754461144  \u2022  kanchangarden2026@gmail.com', LEFT + 120, 76)
    .text('https://organicterracegarden.com/', LEFT + 120, 90);

  doc.font('NotoSans-Bold').fontSize(24).fillColor(GREEN)
    .text('INVOICE', LEFT + 340, 47, { width: CONTENT_WIDTH - 340, align: 'right' });
  doc.font('NotoSans-Regular').fontSize(9).fillColor(MUTED)
    .text(`Invoice reference: INV-${order.orderNumber}`, LEFT + 300, 80, {
      width: CONTENT_WIDTH - 300,
      align: 'right',
    })
    .text(`Order number: ${order.orderNumber}`, LEFT + 300, 95, {
      width: CONTENT_WIDTH - 300,
      align: 'right',
    })
    .text(`Order date: ${order.orderDate}`, LEFT + 300, 110, {
      width: CONTENT_WIDTH - 300,
      align: 'right',
    });

  doc.moveTo(LEFT, 132).lineTo(LEFT + CONTENT_WIDTH, 132).strokeColor(BORDER).stroke();
  doc.y = 153;

  const detailTop = doc.y;
  doc.roundedRect(LEFT, detailTop, CONTENT_WIDTH, 113, 6).fill(PALE_GREEN);
  doc.font('NotoSans-Bold').fontSize(9.5).fillColor(GREEN)
    .text('BILLING / DELIVERY DETAILS', LEFT + 14, detailTop + 14);
  doc.font('NotoSans-Bold').fontSize(10).fillColor(GREEN)
    .text(clean(order.customerName) || 'Customer', LEFT + 14, detailTop + 36, { width: 245 });
  doc.font('NotoSans-Regular').fontSize(8.5).fillColor(MUTED)
    .text(clean(order.customerPhone) || 'Phone not available', LEFT + 14, detailTop + 54, { width: 245 })
    .text(clean(order.customerEmail) || 'Email not available', LEFT + 14, detailTop + 69, { width: 245 });
  doc.font('NotoSans-Bold').fontSize(9.5).fillColor(GREEN)
    .text('Delivery address', LEFT + 290, detailTop + 36);
  doc.font('NotoSans-Regular').fontSize(8.5).fillColor(MUTED)
    .text(addressLines(order).join('\n'), LEFT + 290, detailTop + 54, { width: 210, lineGap: 2 });
  doc.y = detailTop + 135;

  doc.font('NotoSans-Bold').fontSize(11).fillColor(GREEN).text('ORDER ITEMS');
  doc.moveDown(0.55);
  drawTableHeader(doc);

  const items = order.items || [];
  items.forEach((item, index) => {
    const productText = [clean(item.productName), clean(item.variant || item.potType)].filter(Boolean).join('\n');
    const rowHeight = Math.max(30, doc.heightOfString(productText, { width: 185 }) + 13);
    if (doc.y + rowHeight > PAGE_HEIGHT - 85) {
      doc.addPage();
      doc.font('NotoSans-Bold').fontSize(11).fillColor(GREEN).text('ORDER ITEMS (CONTINUED)');
      doc.moveDown(0.55);
      drawTableHeader(doc);
    }

    const y = doc.y;
    doc.font('NotoSans-Regular').fontSize(8.5).fillColor('#263B30');
    doc.text(String(index + 1), LEFT + 8, y, { width: 18 });
    doc.text(productText, LEFT + 28, y, { width: 185, lineGap: 2 });
    doc.text(String(item.quantity), LEFT + 225, y, { width: 30, align: 'right' });
    doc.text(money(item.price), LEFT + 265, y, { width: 72, align: 'right' });
    doc.text(item.discountPerUnit > 0 ? money(item.discountPerUnit * item.quantity) : '\u2014', LEFT + 345, y, {
      width: 72,
      align: 'right',
    });
    doc.text(money(item.totalPrice), LEFT + 425, y, { width: 72, align: 'right' });
    doc.moveTo(LEFT, y + rowHeight - 5).lineTo(LEFT + CONTENT_WIDTH, y + rowHeight - 5)
      .strokeColor('#E8F0E6').stroke();
    doc.y = y + rowHeight;
  });

  if (doc.y + 150 > PAGE_HEIGHT - 80) doc.addPage();
  doc.moveDown(1);
  const summaryTop = doc.y;
  const summary: Array<[string, string]> = [
    ['Subtotal', money(order.subtotal)],
    ['Savings', order.totalSavings > 0 ? `-${money(order.totalSavings)}` : money(0)],
    ...(order.couponCode ? [[`Coupon (${order.couponCode})`, `-${money(order.couponDiscountAmount || 0)}`] as [string, string]] : []),
    ['Delivery charge', money(order.deliveryFee)],
  ];
  const summaryHeight = 77 + summary.length * 20;
  doc.roundedRect(LEFT + 300, summaryTop, CONTENT_WIDTH - 300, summaryHeight, 6).fill(PALE_GREEN);
  doc.font('NotoSans-Bold').fontSize(10).fillColor(GREEN).text('ORDER SUMMARY', LEFT + 316, summaryTop + 14);
  summary.forEach(([label, value], index) => {
    const y = summaryTop + 38 + index * 20;
    doc.font('NotoSans-Regular').fontSize(8.5).fillColor(MUTED).text(label, LEFT + 316, y);
    doc.text(value, LEFT + 400, y, { width: 104, align: 'right' });
  });
  const totalDividerY = summaryTop + 39 + summary.length * 20;
  const grandTotalY = totalDividerY + 12;
  doc.moveTo(LEFT + 316, totalDividerY).lineTo(LEFT + CONTENT_WIDTH - 16, totalDividerY)
    .strokeColor(BORDER).stroke();
  doc.font('NotoSans-Bold').fontSize(11).fillColor(GREEN).text('Grand total', LEFT + 316, grandTotalY);
  doc.text(money(order.totalAmount), LEFT + 400, grandTotalY, { width: 104, align: 'right' });
  const paymentTop = summaryTop;
  doc.font('NotoSans-Bold').fontSize(9.5).fillColor(GREEN).text('PAYMENT', LEFT, paymentTop + 12);
  doc.font('NotoSans-Regular').fontSize(9).fillColor(MUTED)
    .text(`Method: ${order.paymentMethod === 'cod' ? 'Cash on Delivery' : 'Online Payment'}`, LEFT, paymentTop + 35)
    .text(`Status: ${order.paymentMethod === 'cod' && order.paymentStatus === 'pending'
      ? 'Payment Pending \u2013 Cash on Delivery'
      : order.paymentStatus}`, LEFT, paymentTop + 53)
    .text(`Order status: ${order.orderStatus}`, LEFT, paymentTop + 71);

  const pageRange = doc.bufferedPageRange();
  for (let pageIndex = pageRange.start; pageIndex < pageRange.start + pageRange.count; pageIndex += 1) {
    doc.switchToPage(pageIndex);
    drawFooter(doc, pageIndex - pageRange.start + 1);
  }
  doc.flushPages();
  doc.end();
  await new Promise<void>((resolve, reject) => {
    doc.once('end', resolve);
    doc.once('error', reject);
  });
  return Buffer.concat(chunks);
}
