import { describe, expect, it } from 'vitest';
import { normalizeStatementText, normalizeStatementWithLineMap } from '@/lib/parsers/normalization';
import type { StatementTableInfo } from '@/lib/parsers/extraction/extractionTypes';

describe('currency text supplied to PDF extraction', () => {
  it.each([
    ['â‚¹', '₹'], ['â‚¬', '€'], ['â‚±', '₱'], ['â‚º', '₺'],
    ['â‚©', '₩'], ['Â£', '£'], ['Â¥', '¥'],
  ])('decodes %s before Unicode cleanup can change the amount', (bad, good) => {
    const raw = 'Café ' + bad + '500.00';
    expect(normalizeStatementText(raw)).toBe('Café ' + good + '500.00');
    expect(normalizeStatementWithLineMap(raw).text).toBe('Café ' + good + '500.00');
  });

  it.each([
    'CNY 100||JPY 100||LKR 100||NPR 100||PKR 100||Rs. 100',
    'Php 500 Baht 500 EUR/USD Rupees 200 ₨ 500',
    'HDFC NEFT UPI\nTerminal C 12||C 1,23,456.78',
    'Barclays\nOrder #123||GBP 21.50', 'BDO P 500||Bangkok Bank B 100',
    'ICICI INR 100||AMAZON ACCESSORY STORE||C 500', '¬ is a logical NOT',
  ])('does not infer money from prose or replace explicit currency in %s', raw => {
    expect(normalizeStatementText(raw)).toBe(raw);
    expect(normalizeStatementWithLineMap(raw).text).toBe(raw);
  });
});

function table(header: string, row: string, role: StatementTableInfo['columns'][number]['type'] = 'amount') {
  const source = 'Barclays HDFC\n\n\nDescription||Reference||Rewards||' + header + '\nOrder #123||C 12||+140||' + row;
  const metadata: StatementTableInfo = {
    headerLineIndex: 3, dataRowLineIndexes: [4],
    columns: [
      { headerText: 'Description', type: 'description' }, { headerText: 'Reference', type: 'reference' },
      { headerText: 'Rewards', type: 'unknown' }, { headerText: header, type: role },
    ],
  };
  return { source, metadata };
}

describe('only repair a complete amount in an identified monetary column', () => {
  it.each([
    ['INR', 'C 5000.00', '₹5000.00'], ['INR', 'C 5,000.00', '₹5,000.00'],
    ['INR', 'C 1,23,456.78', '₹1,23,456.78'], ['₹', 'C 1,23,45,678', '₹1,23,45,678'],
    ['inr', '-C 500', '-₹500'], ['INR', 'C - 123.45', '₹-123.45'],
    ['PHP', 'P 1,000', '₱1,000'], ['THB', 'B 5,000', '฿5,000'],
    ['KRW', 'W 50,000', '₩50,000'],
    ['JPY', '\\ 10,000', '¥10,000'], ['CNY', '\\ 10.50', '¥10.50'],
    ['GBP', '# 2,500.00', '£2,500.00'], ['EUR', '¬ 200', '€200'],
  ])('repairs %s %s without touching neighbouring fields', (code, raw, expected) => {
    const header = 'Amount (' + code + ')';
    const { source, metadata } = table(header, raw);
    expect(normalizeStatementWithLineMap(source, [metadata])).toEqual({
      lineMap: [0, null, null, 2, 3],
      text: 'Barclays HDFC\n\nDescription||Reference||Rewards||' + header + '\nOrder #123||C 12||+140||' + expected,
    });
  });

  it.each(['debit', 'credit', 'balance'] as const)('repairs the %s column', role => {
    const { source, metadata } = table(role + ' INR', 'C 250', role);
    expect(normalizeStatementWithLineMap(source, [metadata]).text).toContain('||₹250');
  });

  it.each([
    ['Amount TRY', 'TL 1.234,56'], ['Amount', 'C 500'], ['Amount (Rs.)', 'C 500'], ['Amount GBP USD', '#123'],
    ['Amount INR', 'B 500'], ['Amount INR', 'C 1,2,34'], ['Amount INR', 'C 500.123'],
    ['Amount JPY', '\\ 500.25'], ['Amount GBP', 'Order #123'], ['Amount INR', 'C 500 USD'],
    ['Amount INR', 'C'], ['Amount INR', 'C 500||20'], ['Amount INR', 'C 500 Cr'],
  ])('leaves insufficient or conflicting evidence intact for %s %s', (header, cell) => {
    const { source, metadata } = table(header, cell);
    expect(normalizeStatementWithLineMap(source, [metadata]).text).toBe(source.replace('\n\n\n', '\n\n'));
  });

  it('refuses unknown roles, overlapping row ownership and stale headers', () => {
    const { source, metadata } = table('Amount INR', 'C 500');
    const unknown = table('Amount INR', 'C 500', 'unknown').metadata;
    for (const tables of [[unknown], [metadata, metadata], [{ ...metadata, headerLineIndex: 0 }]]) {
      expect(normalizeStatementWithLineMap(source, tables).text).toContain('||C 500');
    }
  });
});
