import { describe, it, expect } from 'vitest';
import { normalizeStatementText, normalizeStatementWithLineMap } from '@/lib/parsers/normalization';


describe.each([
  { route: 'plain', normalize: normalizeStatementText },
  { route: 'mapped', normalize: (raw: string) => normalizeStatementWithLineMap(raw).text },
])('source-context preservation: $route', ({ normalize }) => {
  it('retains a second header row, empty cells and a printed page boundary', () => {
    const source = 'Date||Description||||||Amount (in INR)\n||||||||Points||\n15/07/2025||MERCHANT||$11.40||30||979.68\n--- PAGE BREAK ---';
    expect(normalize(source)).toBe(source);
  });

  it('preserves rupee symbols in headers alongside other currency cues', () => {
    const source = 'Amount (in ₹)||Amount (USD)||Amount (€)||Amount (in C)';
    expect(normalize(source)).toBe(source);
  });

  it('preserves printed Rs. headers through currency repair and statement cleanup', () => {
    const source = 'Date||Transaction Description||||||Feature Reward Points||Amount (in Rs.)';
    expect(normalize(source)).toBe(source);
    // Literal text controls: these headers do not pass through the Rs. substitution.
    expect(normalize('Amount (in INR)||Amount (USD)||Amount (in C)'))
      .toBe('Amount (in INR)||Amount (USD)||Amount (in C)');
  });

  it('preserves domestic and foreign currency cues without moving or changing amounts', () => {
    const source = 'INR statement\nDate||Description||Original||Points||Amount (in Rs.)\n15/07/2025||Merchant||$11.40||30||Rs. 979.68\n16/07/2025||Merchant||||||₹981.26';
    expect(normalize(source)).toBe(source);
    expect(normalize('PKR statement\nAmount (in Rs.)\nRs. 500.00'))
      .toBe('PKR statement\nAmount (in Rs.)\nRs. 500.00');
  });
});

describe('normalizeStatementWithLineMap', () => {
  it('retains row identities without guessing an unlabelled currency and blank collapse', () => {
    const raw = '\nINR statement\n\n\nDate||Description||Amount\n2025-10-01||Merchant USD 30.54||C 700.79\n\n';
    expect(normalizeStatementWithLineMap(raw)).toEqual({
      text: 'INR statement\n\nDate||Description||Amount\n2025-10-01||Merchant USD 30.54||C 700.79',
      lineMap: [null, 0, null, null, 2, 3, null, null],
    });
  });

  it('does not join separate geometry rows while repairing numbers within a row', () => {
    const result = normalizeStatementWithLineMap('1,\n299.00\n1, 299 . 00');
    expect(result.text).toBe('1,\n299.00\n1,299.00');
    expect(result.lineMap).toEqual([0, 1, 2]);
  });

  it('maps controls to null but retains non-Latin lines and following rows', () => {
    expect(normalizeStatementWithLineMap('\u0000\n\u4e00\nDate\r\nMerchant\n')).toEqual({
      text: '一\nDate\nMerchant', lineMap: [null, 0, 1, 2, null],
    });
  });
});

describe.each([
  { route: 'plain', normalize: normalizeStatementText },
  { route: 'mapped', normalize: (raw: string) => normalizeStatementWithLineMap(raw).text },
])('A-08 $route readable-text preservation', ({ normalize }) => {
  it('preserves accented and Indic transaction narration', () => {
    expect(normalize('2025-11-02 Café नमस्ते 100.00')).toBe('2025-11-02 Café नमस्ते 100.00');
  });

  it.each(['一 東京', 'مطعم שלום', 'Εστιατόριο Москва', '👩‍💻 ☕️', 'क्\u200Dष क्\u200Cष',
    'A\u0301 ि', '“Merchant” — référence № 7'])('retains readable name %s under existing NFKC normalization', name => {
    expect(normalize(name)).toBe(name.normalize('NFKC'));
  });

  it('normalizes decomposed accents without deleting them', () => {
    expect(normalize('Cafe\u0301')).toBe('Café');
  });

  it('removes C0/C1 controls except permitted layout characters', () => {
    const controls = Array.from({ length: 160 }, (_, code) => code)
      .filter(code => (code < 32 || code >= 127) && ![9, 10, 13].includes(code))
      .map(code => String.fromCharCode(code)).join('');
    expect(normalize(`Café${controls} नमस्ते`)).toBe('Café नमस्ते');
    expect(normalize(controls)).toBe('');
  });

  it('removes BOM while preserving language joiners and variation selectors', () => {
    expect(normalize('\uFEFFCafé\uFEFF क्\u200Dष\uFEFF ☕\uFE0F')).toBe('Café क्\u200Dष ☕\uFE0F');
  });

  it('preserves lines and pipe cells while applying existing whitespace and number repairs', () => {
    const raw = '\uFEFFDate||Description||Amount\r\n2025-11-02||Café नमस्ते||1, 299 . 00\r\n東京\tReference';
    expect(normalize(raw)).toBe('Date||Description||Amount\n2025-11-02||Café नमस्ते||1,299.00\n東京 Reference');
  });

  it('preserves euro and rupee symbols in amount cells', () => {
    expect(normalize('EUR statement\nCafé €100.00')).toBe('EUR statement\nCafé €100.00');
    expect(normalize('INR statement\nनमस्ते ₹100.00')).toBe('INR statement\nनमस्ते ₹100.00');
  });
});

describe('A-08 geometry provenance', () => {
  it('maps preserved wrapped scripts without joining or losing following rows', () => {
    const raw = '\u0000\n一\n\n\uFEFF\nDate||Description||Amount\n2025-11-02||Café||100.00\nनमस्ते 東京\n2025-11-03||Other||200.00\n';
    expect(normalizeStatementWithLineMap(raw)).toEqual({
      text: '一\n\nDate||Description||Amount\n2025-11-02||Café||100.00\nनमस्ते 東京\n2025-11-03||Other||200.00',
      lineMap: [null, 0, null, null, 2, 3, 4, 5, null],
    });
  });
});

describe('normalizeStatementText', () => {
  it('normalizes unicode (non-breaking space)', () => {
    const result = normalizeStatementText('Amount\u00A01,299');
    expect(result).toContain('Amount');
    expect(result).toContain('1,299');
  });

  it('fixes broken numbers (comma split by newline)', () => {
    const result = normalizeStatementText('1,\n299.00');
    expect(result).toContain('1,299.00');
  });

  it('collapses multiple spaces', () => {
    const result = normalizeStatementText('AMAZON    IN    1299');
    expect(result).toBe('AMAZON IN 1299');
  });

  it('trims leading/trailing whitespace', () => {
    const result = normalizeStatementText('  text  \n\n  ');
    expect(result).toBe('text');
  });

  it('removes empty lines', () => {
    const result = normalizeStatementText('line1\n\n\nline2');
    expect(result).toBe('line1\n\nline2');
  });

  it('handles empty input', () => {
    const result = normalizeStatementText('');
    expect(result).toBe('');
  });

  it('preserves valid multi-line text', () => {
    const input = 'Date,Desc,Amount\n01/01,AMAZON,1299';
    const result = normalizeStatementText(input);
    expect(result).toBe('Date,Desc,Amount\n01/01,AMAZON,1299');
  });

  it('handles very long text without hanging', () => {
    const text = 'A'.repeat(50000);
    const result = normalizeStatementText(text);
    expect(result).toBe(text); // Single word should pass through unchanged
  });
});

describe.each([
  { route: 'plain', normalize: normalizeStatementText },
  { route: 'mapped', normalize: (source: string) => normalizeStatementWithLineMap(source).text },
])('$route statement boundaries', ({ normalize }) => {
  it.each('INR EUR GBP JPY KRW TRY THB PHP USD AUD CAD SGD HKD MYR IDR VND CNY BDT PKR NPR LKR'.split(' '))(
    'keeps a %s heading separate from the date and preserves the code on the amount', code => {
      const raw = 'Amount ' + code + '\n17/04/2025 Café ' + code + ' 500';
      expect(normalize(raw)).toBe(raw);
    });
  it.each(['--- PAGE BREAK ---\n\n19/04/2025 Books 50.50', 'Fee -\n19/04/25 Taxi 100',
    '1,\n2025-12-12 Coffee 38', '100.\n12/05/25 Coffee 100', 'Amount ¬\n17/04/2025 Cafe 50',
    '1,\n299.00 reference', '18/04/25||Shop||10.00 - 20.00'])('preserves %s', source => {
    expect(normalize(source)).toBe(source);
  });
  it('repairs spaced decimals without changing signs or currency', () => {
    expect(normalize('KWD - 12 . 345||INR 1, 234 . 50||JPY 800')).toBe('KWD -12.345||INR 1,234.50||JPY 800');
  });
});

it('rejoins a split monetary value only across adjacent plain lines', () => {
  expect(normalizeStatementText('Fee 1,\n299.00\n\n1,\n\n299.00')).toBe('Fee 1,299.00\n\n1,\n\n299.00');
});
