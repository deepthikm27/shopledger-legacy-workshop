var test = require('node:test');
var assert = require('node:assert/strict');
var invoice = require('../lib/invoice');
var orders = require('../lib/orders');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');

function recordOrder(db, items, coupon, status) {
  var totals = pricing.computeTotals(items, coupon);
  return orders.add(db, {
    date: '01/01/2022',
    items: items,
    coupon: coupon,
    status: status,
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total
  });
}

function mixedCart() {
  return [
    { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 500, qty: 2 },
    { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 1000, qty: 1 }
  ];
}

test('printable invoice matches the billed total and GST for a discounted mixed-rate order', function () {
  var db = { orders: [], nextOrderId: 1 };
  var order = recordOrder(db, mixedCart(), 'SAVE10');
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual(
    { total: figures.total, gst: figures.tax },
    { total: order.total, gst: order.tax }
  );
  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [46.25, 111]);
  assert.deepEqual([figures.cgst, figures.sgst], [78.63, 78.62]);
  assert.deepEqual(figures.rows.map(function (row) { return row.gstPercent; }), [5, 12]);
  assert.equal(figures.discount, 150);
  var html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹157\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('checkout caps SAVE10 and allocates it before applying each HSN rate', function () {
  assert.deepEqual(pricing.computeTotals(mixedCart(), 'SAVE10'), {
    subtotal: 2000,
    discount: 150,
    taxable: 1850,
    tax: 157.25,
    cgst: 78.63,
    sgst: 78.62,
    total: 2007.25,
    lines: [
      { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 1000,
        discount: 75, taxable: 925, tax: 46.25, net: 971.25 },
      { id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12, gross: 1000,
        discount: 75, taxable: 925, tax: 111, net: 1036 }
    ]
  });
});

test('flat coupon reduces taxable value on both checkout and invoice', function () {
  var db = { orders: [], nextOrderId: 1 };
  var order = recordOrder(db, [{ name: 'Tea', hsn: '0902', price: 300, qty: 1 }], 'FLAT50');
  var figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([order.discount, order.tax, order.total], [50, 45, 295]);
  assert.deepEqual([figures.discount, figures.tax, figures.total], [50, 45, 295]);
});

test('invoice sums rounded line GST the same way as checkout', function () {
  var db = { orders: [], nextOrderId: 1 };
  var items = [
    { name: 'First', price: 0.10, qty: 1, gstRate: 5 },
    { name: 'Second', price: 0.10, qty: 1, gstRate: 5 }
  ];
  var order = recordOrder(db, items, '');
  var figures = invoice.computeInvoiceFigures(order);
  assert.equal(order.tax, 0.02);
  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [0.02, 0.01, 0.01, 0.22]);
});

test('GST reconciliation compares stored figures and skips cancelled orders', function () {
  var db = { orders: [], nextOrderId: 1 };
  var legacy = recordOrder(db, mixedCart(), 'SAVE10');
  // Simulate a historical record with figures that differ from today's pricing rules.
  legacy.tax = 150;
  legacy.total = 2000;
  var matched = recordOrder(db, mixedCart(), 'SAVE10');
  recordOrder(db, mixedCart(), 'SAVE10', 'cancelled');

  var result = reports.getGstReconciliation(db);
  assert.equal(result.totalChecked, 2);
  assert.equal(result.mismatchCount, 1);
  assert.equal(result.totalDelta, 7.25);
  assert.deepEqual(result.rows[0], {
    orderId: 1, date: '01/01/2022', customer: 'Walk-in', coupon: 'SAVE10',
    ledgerSubtotal: 2000, ledgerDiscount: 150, ledgerTax: 150, ledgerTotal: 2000,
    invoiceDiscount: 150, invoiceTax: 157.25, invoiceTotal: 2007.25, delta: 7.25, matched: false
  });
  assert.equal(result.rows[1].orderId, matched.id);
  assert.equal(result.rows[1].matched, true);
  assert.match(invoice.render(legacy), /Accountant Reconciliation Notice/);
  assert.doesNotMatch(invoice.render(matched), /Accountant Reconciliation Notice/);
});
