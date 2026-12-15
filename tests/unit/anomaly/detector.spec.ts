import { describe, it, expect } from 'vitest';
import { calculateCategoryStats } from '@/lib/anomaly/categoryStats';
import { detectAnomalies, findDuplicateMatches } from '@/lib/anomaly/detector';
import { TransactionType, FrequencyPeriod, AnomalyType, SourceType } from '@/types';
import { makeTransaction, makeCategory } from '@tests/unit/factories';

// Full-matrix definition used only as an independent small-input oracle.
function referenceSimilarity(a: string, b: string): number {
  const left = a.toLowerCase().trim();
  const right = b.toLowerCase().trim();
  if (left === right) return 1;
  const matrix = Array.from({ length: left.length + 1 }, (_, i) =>
    Array.from({ length: right.length + 1 }, (_, j) => i === 0 ? j : j === 0 ? i : 0));
  for (let i = 1; i <= left.length; i++) {
    for (let j = 1; j <= right.length; j++) {
      matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
    }
  }
  return 1 - matrix[left.length][right.length] / Math.max(left.length, right.length);
}

describe('merchant grouping for frequency warnings', () => {
  it('groups case variants, leading codes and numbers by the first three words only', () => {
    const rows = ['AMZN * City Book Store Delhi', '12345 CITY BOOK STORE Mumbai',
      'city book store Pune', 'City Book Club Delhi'].map((description, i) =>
      makeTransaction({ id: String(i), description, amount: 100 + i }));
    const result = detectAnomalies(rows);
    for (const row of result.slice(0, 3)) {
      expect(row.anomalyDetails).toMatchObject({ frequencyCount: 3, frequencyPeriod: FrequencyPeriod.TwentyFourHours });
    }
    expect(result[3].anomalyTypes).toBeUndefined();
  });
});

describe('calculateCategoryStats', () => {
  it('calculates mean and stdDev for categories with 5+ transactions', () => {
    const txns = [
      makeTransaction({ id: '1', amount: 100, category: makeCategory('dining') }),
      makeTransaction({ id: '2', amount: 200, category: makeCategory('dining') }),
      makeTransaction({ id: '3', amount: 300, category: makeCategory('dining') }),
      makeTransaction({ id: '4', amount: 400, category: makeCategory('dining') }),
      makeTransaction({ id: '5', amount: 500, category: makeCategory('dining') }),
    ];
    const stats = calculateCategoryStats(txns);
    expect(stats['INR:dining']).toBeDefined();
    expect(stats['INR:dining'].count).toBe(5);
    expect(stats['INR:dining'].mean).toBe(300);
    expect(stats['INR:dining'].stdDev).toBeCloseTo(Math.sqrt(20000), 10);
  });

  it('skips categories with fewer than 5 transactions', () => {
    const txns = [
      makeTransaction({ id: '1', amount: 100, category: makeCategory('dining') }),
      makeTransaction({ id: '2', amount: 200, category: makeCategory('dining') }),
      makeTransaction({ id: '3', amount: 300, category: makeCategory('dining') }),
    ];
    const stats = calculateCategoryStats(txns);
    expect(stats['INR:dining']).toBeUndefined();
  });

  it('skips categories with zero stdDev', () => {
    const txns = Array.from({ length: 5 }, (_, i) =>
      makeTransaction({ id: `${i}`, amount: 100, category: makeCategory('dining') })
    );
    const stats = calculateCategoryStats(txns);
    expect(stats['INR:dining']).toBeUndefined();
  });

  it('excludes non-expense transactions', () => {
    const txns = Array.from({ length: 5 }, (_, i) =>
      makeTransaction({ id: `${i}`, amount: 5000 + i, type: TransactionType.Credit, category: makeCategory('income', false) })
    );
    const stats = calculateCategoryStats(txns);
    expect(Object.keys(stats)).toHaveLength(0);
  });
});

describe('amount warnings in the saved ledger', () => {
  it.each([
    [1000, AnomalyType.HighAmount, 3],
    [100, AnomalyType.LowAmount, -3],
  ] as const)('flags only the outlier at %s among ten dining purchases', (amount, type, deviation) => {
    // Nine identical payments and one outlier give a population z-score of +3 or -3.
    const rows = Array.from({ length: 10 }, (_, i) => makeTransaction({
      id: String(i), description: 'Restaurant ' + i, amount: i === 0 ? amount : 500,
      category: makeCategory('dining'), date: new Date(2025, 1, 1 + i * 3),
    }));
    const other = rows[0].cloneWith({ id: 'other', category: 'shopping', description: 'Bookstore' });
    const credit = rows[0].cloneWith({ id: 'credit', type: TransactionType.Credit, transactionSubType: 'refund' });
    const result = detectAnomalies([...rows, other, credit]);
    expect(result[0].anomalyTypes).toEqual([type]);
    expect(result[0].anomalyDetails?.amountDeviation).toBeCloseTo(deviation, 10);
    expect(result.slice(1).every(row => !row.isAnomaly)).toBe(true);
  });
});

describe('duplicate matching contract', () => {
  const charge = (id: string, amount: number, localCurrency: string) => makeTransaction({
    id, amount, localCurrency, description: 'City Books', date: '2026-01-01', transactionSubType: 'purchase',
  });

  it.each([
    ['INR', 10, 10.01, false], ['INR', 100, 100.01, false],
    ['INR', 1.005, 1.01, true], ['INR', 1.005, 1, false],
    ['INR', 0.1 + 0.2, 0.3, true],
    ['JPY', 100, 100.49, true], ['JPY', 100, 100.5, false],
    ['KWD', 10, 10.001, false], ['KWD', 10.001, 10.0014, true],
  ] as const)('compares %s %s and %s at billed precision', (code, left, right, match) => {
    const a = charge('a', left, code);
    const b = charge('b', right, code);
    expect(a.localCurrency.code).toBe(code);
    for (const [first, second] of [[a, b], [b, a]]) {
      const rows = [first, second];
      const expected = match ? second.id : undefined;
      expect(findDuplicateMatches(first, rows).map(row => row.id)).toEqual(match ? [second.id] : []);
      expect(detectAnomalies(rows)[0].anomalyDetails?.duplicateOf).toBe(expected);
    }
  });

  it('skips equal numbers in another billed currency and still finds every local match', () => {
    const a = charge('a', 100, 'INR');
    const rows = [a, charge('usd', 100, 'USD'), charge('b', 100, 'INR'), charge('c', 100, 'INR')];
    expect(findDuplicateMatches(a, rows).map(row => row.id)).toEqual(['b', 'c']);
    expect(detectAnomalies(rows).map(row => row.anomalyDetails?.duplicateOf)).toEqual(['b', undefined, 'a', 'a']);
  });

  it('uses the billed charge even when two purchases have the same foreign price', () => {
    const rows = [850, 851, 850].map((amount, i) => makeTransaction({
      id: String(i), amount, localCurrency: 'INR', originalCurrency: 'USD', originalAmount: 10,
      sourceType: SourceType.CreditCard, transactionSubType: 'purchase', isInternationalTransaction: true,
      description: 'City Books', date: '2026-01-01',
    }));
    expect(findDuplicateMatches(rows[0], rows).map(row => row.id)).toEqual(['2']);
    expect(detectAnomalies(rows).map(row => row.anomalyDetails?.duplicateOf)).toEqual(['2', undefined, '0']);
  });

  it('requires five purchases in each category and currency before computing a baseline', () => {
    const rows = ['INR', 'USD'].flatMap(code => [1, 2, 3, 4].map(n => charge(code + n, n, code)));
    expect(calculateCategoryStats(rows)).toEqual({});
    rows.push(charge('inr5', 5, 'INR'), charge('usd5', 10, 'USD'));
    expect(calculateCategoryStats(rows)).toMatchObject({
      'INR:shopping': { count: 5, mean: 3 }, 'USD:shopping': { count: 5, mean: 4 },
    });
  });

  it('keeps an acknowledged pair dismissed when a third match arrives and flags the new row', () => {
    const before = detectAnomalies([charge('a', 100, 'INR'), charge('b', 100, 'INR')])
      .map(row => row.cloneWith({ dismissedAnomalyTypes: [AnomalyType.Duplicate] }));
    const after = detectAnomalies([...before, charge('c', 100, 'INR')], before);
    expect(after.map(row => row.dismissedAnomalyTypes)).toEqual([['duplicate'], ['duplicate'], []]);
    expect(after[2].anomalyTypes).toContain(AnomalyType.Duplicate);
    expect(after[2].anomalyDismissed).toBe(false);
    expect(findDuplicateMatches(after[0], after).map(row => row.id)).toEqual(['b', 'c']);
  });

  it('isolates category averages and dismissals from other billed currencies', () => {
    const inr = Array.from({ length: 9 }, (_, i) => charge('inr-' + i, 8000 + i * 100, 'INR'));
    const usd = charge('usd', 100, 'USD');
    const mixed = detectAnomalies([...inr, usd]);
    expect(mixed[9].anomalyTypes).not.toContain(AnomalyType.LowAmount);
    const before = detectAnomalies([...inr, charge('high', 50000, 'INR')]);
    expect(before[9].anomalyTypes).toContain(AnomalyType.HighAmount);
    before[9] = before[9].cloneWith({ dismissedAnomalyTypes: [AnomalyType.HighAmount] });
    const after = detectAnomalies([...before, charge('big-usd', 90000, 'USD')], before);
    expect(after[9].dismissedAnomalyTypes).toEqual([AnomalyType.HighAmount]);
    expect(after[9].anomalyDetails?.amountDeviation).toBe(before[9].anomalyDetails?.amountDeviation);
  });

  const hour = 60 * 60 * 1000;
  const base = Date.parse('2025-10-01T12:00:00Z');
  const purchase = (id: string, description: string, amount = 100, offset = 0) => makeTransaction({
    id, description, amount, date: new Date(base + offset).toISOString(), transactionSubType: 'purchase',
  });

  it('lists all matching rows and excludes the edited row when its evidence changes', () => {
    const rows = ['a', 'b', 'c', 'd'].map(id => purchase(id, 'SAV HOLDINGS GROUP, INC. 8885808790', 848.45));
    expect(findDuplicateMatches(rows[0], rows).map(row => row.id)).toEqual(['b', 'c', 'd']);
    const corrected = rows[0].cloneWith({ description: 'UNRELATED PURCHASE' });
    const current = [corrected, ...rows.slice(1)];
    expect(findDuplicateMatches(corrected, current)).toEqual([]);
    expect(findDuplicateMatches(rows[1], current).map(row => row.id)).toEqual(['c', 'd']);
    expect(detectAnomalies(current)[1].anomalyDetails?.duplicateOf).toBe('c');
  });

  it('rejects a blank purchase description before it can match another row', () => {
    expect(() => purchase('empty', '')).toThrow(/description must be a nonblank string/);
  });

  it('checks the saved warning and full match list against independent edit distances', () => {
    const short = Array.from({ length: 5 }, (_, index) =>
      Array.from({ length: 2 ** (index + 1) }, (_, value) => value.toString(2).padStart(index + 1, '0'))).flat();
    const strings = [...short, ' A B ', 'a b', 'MARKET PURCHASE', 'market.purchases', 'किराना', 'किराणा', '😀X', '😁X'];
    for (const left of strings) for (const right of strings) {
      const rows = [purchase('left', left), purchase('right', right)];
      const match = referenceSimilarity(left, right) >= 0.8;
      expect(findDuplicateMatches(rows[0], rows).map(row => row.id)).toEqual(match ? ['right'] : []);
      expect(detectAnomalies(rows)[0].anomalyDetails?.duplicateOf).toBe(match ? 'right' : undefined);
    }
  });

  it.each([
    ['abcde', 'abxde', true], // 1 - 1/5 is exactly the accepted boundary.
    ['abcdefghij', 'abxxefghij', true],
    ['abcdefghij', 'abxxx fghij', false],
    ['abcde', 'abcdeX', true],
    ['abcde', 'abcdeXX', false],
    [' MARKET ', 'market', true],
    ['किराना दुकान', 'किराणा दुकान', true],
  ] as const)('preserves the similarity boundary for %s / %s', (left, right, matches) => {
    const a = purchase('a', left);
    const b = purchase('b', right);
    expect(referenceSimilarity(left, right) >= 0.8).toBe(matches);
    expect(findDuplicateMatches(a, [a, b]).map(row => row.id)).toEqual(matches ? ['b'] : []);
    for (const row of detectAnomalies([a, b])) {
      expect(row.anomalyDetails?.duplicateOf).toBe(matches ? row.id === 'a' ? 'b' : 'a' : undefined);
    }
  });

  it.each([
    { name: 'exactly 48h before', offset: -48 * hour, amount: 100, matches: true },
    { name: 'exactly 48h after', offset: 48 * hour, amount: 100, matches: true },
    { name: 'one millisecond before the window', offset: -48 * hour - 1, amount: 100, matches: false },
    { name: 'one millisecond after the window', offset: 48 * hour + 1, amount: 100, matches: false },
    { name: 'rounds up to the same billed amount', offset: 0, amount: 99.995, matches: true },
    { name: 'rounds up to a different billed amount', offset: 0, amount: 100.005, matches: false },
    { name: 'two paise apart', offset: 0, amount: 100.02, matches: false },
    { name: 'historical repeated price', offset: -365 * 24 * hour, amount: 100, matches: false },
  ])('$name in the scan and the full match list', ({ offset, amount, matches }) => {
    const a = purchase('a', 'REPEATED GROCERY MARKET');
    const b = purchase('b', 'REPEATED GROCERY MARKET', amount, offset);
    expect(findDuplicateMatches(a, [b, a]).map(row => row.id)).toEqual(matches ? ['b'] : []);
    expect(detectAnomalies([b, a]).find(row => row.id === 'a')?.anomalyDetails?.duplicateOf)
      .toBe(matches ? 'b' : undefined);
  });

  it('skips one-paisa differences and keeps matching rows in input order across time partitions', () => {
    const a = purchase('query', 'REPEATED GROCERY MARKET', 10);
    const firstSame = purchase('first-same', 'REPEATED GROCERY MARKET', 10, 20 * hour);
    const firstLower = purchase('first-lower', 'REPEATED GROCERY MARKET', 9.99, 30 * hour);
    const earlierSame = purchase('earlier-same', 'REPEATED GROCERY MARKET', 10, -30 * hour);
    const rows = [firstLower, firstSame, a, earlierSame];
    expect(findDuplicateMatches(a, rows).map(row => row.id)).toEqual(['first-same', 'earlier-same']);
    expect(detectAnomalies(rows).find(row => row.id === a.id)?.anomalyDetails?.duplicateOf).toBe('first-same');
    expect(detectAnomalies([...rows].reverse()).find(row => row.id === a.id)?.anomalyDetails?.duplicateOf).toBe('earlier-same');
  });

  it('checks earlier fuzzy candidates before a later exact match and skips expired candidates', () => {
    const a = purchase('query', 'REPEATED GROCERY MARKET');
    const fuzzy = purchase('fuzzy', 'REPEATED.GROCERY MARKET');
    const exact = purchase('exact', a.description);
    const expired = purchase('expired', a.description, 100, -49 * hour);
    const rows = [expired, fuzzy, a, exact];
    expect(findDuplicateMatches(a, rows).map(row => row.id)).toEqual(['fuzzy', 'exact']);
    expect(detectAnomalies(rows)[2].anomalyDetails?.duplicateOf).toBe('fuzzy');
  });

  it('never uses refund, income or self rows as a duplicate candidate', () => {
    const a = purchase('query', 'REPEATED GROCERY MARKET');
    const rows = [a, a.cloneWith({ id: 'refund', type: TransactionType.Credit, transactionSubType: 'refund' }),
      a.cloneWith({ id: 'income', type: TransactionType.Credit, transactionSubType: 'income', category: 'income' })];
    expect(findDuplicateMatches(a, rows)).toEqual([]);
    expect(detectAnomalies(rows).some(row => row.anomalyTypes?.includes(AnomalyType.Duplicate))).toBe(false);
  });

  it('matches the independent rule for mixed, reordered repeated-price histories without mutating input', () => {
    const descriptions = ['GROCERY MARKET PURCHASE', 'GROCERY.MARKET PURCHASE', 'UNRELATED MEDICAL STORE', 'OTHER RETAIL', 'किराना दुकान'];
    const rows = Array.from({ length: 80 }, (_, index) => purchase(`pair-${index}`,
      descriptions[index % descriptions.length], [100, 99.995, 100.005, 500][index % 4],
      (index % 11) * 24 * hour + (index % 3)));
    for (const input of [rows, [...rows].reverse()]) {
      const before = input.map(row => row.toJSON());
      const detected = detectAnomalies(input);
      expect(detected.map(row => row.id)).toEqual(input.map(row => row.id));
      for (const a of input) {
        // Hand-calculated paise for the four fixture prices, independent of the detector.
        const paise = new Map([[100, 10000], [99.995, 10000], [100.005, 10001], [500, 50000]]);
        const eligible = input.filter(b => b.id !== a.id && paise.get(b.amount) === paise.get(a.amount) &&
          Math.abs(b.date.getTime() - a.date.getTime()) <= 48 * hour && referenceSimilarity(a.description, b.description) >= 0.8);
        expect(detected.find(b => b.id === a.id)?.anomalyDetails?.duplicateOf).toBe(eligible[0]?.id);
        expect(findDuplicateMatches(a, input).map(row => row.id)).toEqual(eligible.map(row => row.id));
      }
      expect(input.map(row => row.toJSON())).toEqual(before);
    }
  });

  it('does not drop matches when a scan exceeds the description-pair cache capacity or a later scan changes history', () => {
    const rows = Array.from({ length: 1100 }, (_, index) => purchase(`cached-${index}`,
      `REPEATED GROCERY MARKET REFERENCE ${String(index).padStart(6, '0')}`));
    for (const row of detectAnomalies(rows)) {
      expect(row.anomalyDetails?.duplicateOf).toBe(row.id === 'cached-0' ? 'cached-1' : 'cached-0');
    }
    const corrected = rows.slice(0, 2).map((row, index) => row.cloneWith({
      description: index === 0 ? 'NEW MEDICAL PROVIDER' : 'UNRELATED GROCERY MARKET',
    }));
    for (const row of detectAnomalies(corrected)) expect(row.anomalyTypes?.includes(AnomalyType.Duplicate) ?? false).toBe(false);
  });

  it('accepts a one-character extension and rejects a completely different long description', () => {
    const left = 'MARKET'.repeat(250);
    for (const right of [left + 'X', 'Z'.repeat(left.length)]) {
      const a = purchase('long-a', left);
      const b = purchase('long-b', right);
      const matches = right === left + 'X';
      expect(findDuplicateMatches(a, [b]).map(row => row.id)).toEqual(matches ? ['long-b'] : []);
      expect(detectAnomalies([a, b])[0].anomalyDetails?.duplicateOf).toBe(matches ? 'long-b' : undefined);
    }
  });
});

describe('bounded frequency groups', () => {
  const hour = 60 * 60 * 1000;
  const base = new Date('2025-10-01T12:00:00Z').getTime();

  // Deliberately exhaustive definition, independent of the production index:
  // inspect every possible interval containing this row, then count its members.
  function expectedFrequency(times: readonly number[], time: number) {
    for (const window of [
      { duration: 24 * hour, threshold: 3, period: FrequencyPeriod.TwentyFourHours },
      { duration: 7 * 24 * hour, threshold: 5, period: FrequencyPeriod.SevenDays },
    ]) {
      let largest = 0;
      for (const start of times) {
        for (const end of times) {
          if (start <= time && time <= end && end - start <= window.duration) {
            largest = Math.max(largest, times.filter(candidate => candidate >= start && candidate <= end).length);
          }
        }
      }
      if (largest >= window.threshold) return {
        type: AnomalyType.UnusualFrequency, frequencyCount: largest, frequencyPeriod: window.period,
      };
    }
    return null;
  }

  const patterns = [
    { name: 'does not join the two sides of a 48-hour spread', hours: [0, 24, 48] },
    { name: 'includes both exact endpoints of a 24-hour group', hours: [0, 12, 24] },
    { name: 'excludes one millisecond beyond 24 hours', hours: [0, 12, 24 + 1 / hour] },
    { name: 'keeps overlapping groups separate', hours: [0, 10, 20, 30] },
    { name: 'counts all same-timestamp members', hours: [0, 0, 0] },
    { name: 'leaves two purchases unflagged', hours: [0, 1] },
    { name: 'includes a group spanning exactly seven days', hours: [0, 42, 84, 126, 168] },
    { name: 'rejects one millisecond beyond seven days', hours: [0, 42, 84, 126, 168 + 1 / hour] },
    { name: 'does not turn a twelve-day spread into seven days', hours: [0, 72, 144, 216, 288] },
    { name: 'prefers 24 hours when both limits qualify', hours: [0, 2, 4, 6, 8] },
    { name: 'flags a seven-day-only group', hours: [0, 24, 48, 72, 96] },
    { name: 'keeps separated clusters local', hours: [0, 10, 20, 250, 260, 270] },
    { name: 'does not merge an overlapping chain', hours: [0, 4, 8, 12, 16, 20, 24, 28] },
    { name: 'does not apply the largest cluster to later isolated rows', hours: [0, 3, 6, 9, 12, 15, 18, 21, 24, 100, 200] },
  ];

  for (const order of ['ordered', 'reversed', 'interleaved'] as const) {
    it.each(patterns)(`${order}: $name in the saved ledger`, ({ hours }) => {
      const rows = hours.map((offset, index) => makeTransaction({ id: `window-${index}`,
        description: 'WINDOW GROCERY SHOP', amount: 100 + 100 * index,
        date: new Date(base + offset * hour), transactionSubType: 'purchase' }));
      const input = order === 'ordered' ? rows : order === 'reversed' ? [...rows].reverse()
        : rows.filter((_, index) => index % 2 === 1).concat(rows.filter((_, index) => index % 2 === 0));
      const before = input.map(row => row.toJSON());
      const detected = detectAnomalies(input);
      expect(detected.map(row => row.id)).toEqual(input.map(row => row.id));
      const byId = new Map(detected.map(row => [row.id, row]));
      const times = rows.map(row => row.date.getTime());
      for (const row of input) {
        const expected = expectedFrequency(times, row.date.getTime());
        const actual = byId.get(row.id);
        if (!actual) throw new Error(`Detector lost row ${row.id}`);
        expect(actual.anomalyTypes?.includes(AnomalyType.UnusualFrequency) ?? false).toBe(expected !== null);
        expect(actual.anomalyDetails?.frequencyCount).toBe(expected?.frequencyCount);
        expect(actual.anomalyDetails?.frequencyPeriod).toBe(expected?.frequencyPeriod);
      }
      expect(input.map(row => row.toJSON())).toEqual(before);
    });
  }

  it('flags every member of a real group, retaining the largest actual group rather than their union', () => {
    const rows = [0, 10, 20, 30].map((offset, index) => makeTransaction({ id: `overlap-${index}`,
      description: 'OVERLAP GROCERY SHOP', amount: 100 + index * 100, date: new Date(base + offset * hour) }));
    for (const row of detectAnomalies(rows)) {
      expect(row.anomalyTypes).toContain(AnomalyType.UnusualFrequency);
      expect(row.anomalyDetails).toMatchObject({ frequencyCount: 3, frequencyPeriod: FrequencyPeriod.TwentyFourHours });
    }
    const isolated = makeTransaction({ id: 'isolated', description: 'OTHER GROCERY SHOP', amount: 999, date: new Date(base) });
    expect(detectAnomalies([isolated, ...rows])[0].isAnomaly).toBeUndefined();
  });

  it('uses date-only observations consistently and clears the old false flag on a real rescan', () => {
    const rows = [1, 2, 3].map((day, index) => makeTransaction({ id: `calendar-${day}`,
      description: 'CALENDAR GROCERY SHOP', amount: 100 + index * 100, date: new Date(2025, 9, day),
      isAnomaly: true, anomalyTypes: [AnomalyType.UnusualFrequency],
      anomalyDetails: { frequencyCount: 3, frequencyPeriod: FrequencyPeriod.TwentyFourHours } }));
    expect(detectAnomalies(rows).every(row => !row.isAnomaly)).toBe(true);
    const sameDay = rows.map(row => row.cloneWith({ date: new Date(2025, 9, 1).toISOString() }));
    for (const row of detectAnomalies(sameDay)) {
      expect(row.anomalyDetails).toMatchObject({ frequencyCount: 3, frequencyPeriod: FrequencyPeriod.TwentyFourHours });
    }
  });

  it('does not count another merchant, a refund, earnings or a card settlement as purchases', () => {
    const purchases = [0, 1].map((offset, index) => makeTransaction({ id: `purchase-${index}`,
      description: 'WINDOW GROCERY SHOP', amount: 100 + index * 100, date: new Date(base + offset * hour) }));
    const others = [
      makeTransaction({ id: 'other-merchant', description: 'OTHER GROCERY SHOP', amount: 300, date: new Date(base) }),
      makeTransaction({ id: 'refund', description: 'WINDOW GROCERY SHOP', amount: 400, date: new Date(base),
        type: TransactionType.Credit, transactionSubType: 'refund', category: makeCategory('groceries'), sourceType: SourceType.CreditCard }),
      makeTransaction({ id: 'income', description: 'WINDOW GROCERY SHOP', amount: 500, date: new Date(base),
        type: TransactionType.Credit, transactionSubType: 'income', category: makeCategory('income') }),
      makeTransaction({ id: 'settlement', description: 'WINDOW GROCERY SHOP', amount: 600, date: new Date(base),
        type: TransactionType.Credit, transactionSubType: 'debt', category: makeCategory('cc_bill_payment'), sourceType: SourceType.CreditCard }),
    ];
    expect(detectAnomalies([...purchases, ...others]).some(row => row.anomalyTypes?.includes(AnomalyType.UnusualFrequency))).toBe(false);
  });
});

describe('detectAnomalies (full pipeline)', () => {
  it('flags amount anomalies', () => {
    const normalTxns = Array.from({ length: 10 }, (_, i) =>
      makeTransaction({ id: `n${i}`, description: 'THE SWIGGY FOOD ORDER', amount: 300 + i * 20 })
    );
    const outlier = makeTransaction({ id: 'outlier', description: 'EXPENSIVE RESTAURANT BILL', amount: 50000 });
    const allTxns = [...normalTxns, outlier];
    const result = detectAnomalies(allTxns);
    const flagged = result.find(t => t.id === 'outlier');
    expect(flagged?.isAnomaly).toBe(true);
  });

  it('clears anomaly flags when none found', () => {
    // Each transaction has a unique merchant to avoid frequency anomalies
    const txns = Array.from({ length: 5 }, (_, i) =>
      makeTransaction({ id: `t${i}`, description: `MERCHANT ${i} PURCHASE`, amount: 100 + i * 10 })
    );
    const result = detectAnomalies(txns);
    expect(result.every(t => !t.isAnomaly)).toBe(true);
  });

  it('preserves dismissed flag on re-scan', () => {
    const normalTxns = Array.from({ length: 10 }, (_, i) =>
      makeTransaction({ id: `n${i}`, description: 'THE SWIGGY FOOD ORDER', amount: 300 + i * 20 })
    );
    const outlier = makeTransaction({
      id: '1',
      description: 'EXPENSIVE RESTAURANT',
      amount: 50000,
      category: makeCategory('shopping'),
    });
    const txns = detectAnomalies([outlier, ...normalTxns]).map(row =>
      row.id === outlier.id ? row.cloneWith({ anomalyDismissed: true }) : row);
    expect(txns[0].anomalyTypes).toEqual([AnomalyType.HighAmount]);
    const result = detectAnomalies(txns);
    const flagged = result.find(t => t.id === '1');
    expect(flagged?.isAnomaly).toBe(true);
    expect(flagged?.anomalyDismissed).toBe(true);
  });

  it('reports all six daily purchases in a week without claiming three in one day', () => {
    const rows = Array.from({ length: 6 }, (_, i) => makeTransaction({
      id: 'daily-' + i, description: 'Daily Coffee Shop', amount: 5 + i, date: new Date(2024, 0, 10 + i),
    }));
    const result = detectAnomalies(rows);
    expect(result).toHaveLength(6);
    for (const row of result) {
      expect(row.anomalyTypes).toEqual([AnomalyType.UnusualFrequency]);
      expect(row.anomalyDetails).toEqual({ frequencyCount: 6, frequencyPeriod: FrequencyPeriod.SevenDays });
    }
  });
});
