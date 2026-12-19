import { describe, it, expect } from "vitest";
import { groupStatementsByCard, type StatementLike } from "@/lib/creditCard/statementGrouping";

function makeStmt(overrides: Partial<StatementLike> & { cardIssuer: string; cardLastFour: string }): StatementLike {
  return {
    statementDate: new Date("2024-01-15"),
    ...overrides,
  };
}

describe("groupStatementsByCard", () => {
  it('orders mixed date evidence without changing original values or input order', () => {
    const card = { cardIssuer: 'Bank', cardLastFour: '1234' };
    const rows = [
      makeStmt({ ...card, id: 'unknown', statementDate: null }),
      makeStmt({ ...card, id: 'transaction', statementDate: '2026-02-30', lastTransactionDate: '2026-02-15' }),
      makeStmt({ ...card, id: 'period', statementDate: null, statementPeriod: { end: '2026-03-01' },
        lastTransactionDate: '2026-01-01' }),
      makeStmt({ ...card, id: 'issued', statementDate: '2026-03-01T12:00:00', statementPeriod: { end: '2026-02-01' } }),
    ];
    const before = structuredClone(rows);
    const sorted = [...groupStatementsByCard(rows).values()][0];
    expect(sorted.map(row => row.id)).toEqual(['issued', 'period', 'transaction', 'unknown']);
    expect(rows).toEqual(before);
  });

  it("groups statements by card key", () => {
    const stmts = [
      makeStmt({ cardIssuer: "HDFC", cardLastFour: "1234" }),
      makeStmt({ cardIssuer: "HDFC", cardLastFour: "5678" }),
      makeStmt({ cardIssuer: "HDFC", cardLastFour: "1234" }),
    ];

    const groups = groupStatementsByCard(stmts);
    expect(groups.size).toBe(2);
    expect(groups.get(JSON.stringify(['HDFC', '1234']))).toHaveLength(2);
    expect(groups.get(JSON.stringify(['HDFC', '5678']))).toHaveLength(1);
  });

  it("sorts each group by statement date descending", () => {
    const stmts = [
      makeStmt({ cardIssuer: "Visa", cardLastFour: "1111", statementDate: new Date("2024-01-15") }),
      makeStmt({ cardIssuer: "Visa", cardLastFour: "1111", statementDate: new Date("2024-03-20") }),
      makeStmt({ cardIssuer: "Visa", cardLastFour: "1111", statementDate: new Date("2024-02-10") }),
    ];

    const groups = groupStatementsByCard(stmts);
    const sorted = groups.get(JSON.stringify(['Visa', '1111']))!;
    expect(sorted[0].statementDate).toEqual(new Date("2024-03-20"));
    expect(sorted[1].statementDate).toEqual(new Date("2024-02-10"));
    expect(sorted[2].statementDate).toEqual(new Date("2024-01-15"));
  });

  it("orders calendar dates without rewriting their text", () => {
    const stmts = [
      makeStmt({ cardIssuer: "MC", cardLastFour: "9999", statementDate: "2024-01-01" }),
      makeStmt({ cardIssuer: "MC", cardLastFour: "9999", statementDate: "2024-06-01" }),
    ];

    const groups = groupStatementsByCard(stmts);
    const sorted = groups.get(JSON.stringify(['MC', '9999']))!;
    // June should come before January (descending)
    expect(sorted.map(row => row.statementDate)).toEqual(['2024-06-01', '2024-01-01']); // June
  });

  it("returns empty map for empty input", () => {
    const groups = groupStatementsByCard([]);
    expect(groups.size).toBe(0);
  });

  it("creates separate groups for different cards", () => {
    const stmts = [
      makeStmt({ cardIssuer: "Amex", cardLastFour: "0001" }),
      makeStmt({ cardIssuer: "Visa", cardLastFour: "0002" }),
      makeStmt({ cardIssuer: "Amex", cardLastFour: "0001" }),
    ];

    const groups = groupStatementsByCard(stmts);
    expect(groups.size).toBe(2);
    expect(groups.get(JSON.stringify(['Amex', '0001']))).toHaveLength(2);
    expect(groups.get(JSON.stringify(['Visa', '0002']))).toHaveLength(1);
  });

  it('does not collide issuer/suffix pairs containing delimiters or mutate their history', () => {
    const rows = [makeStmt({ cardIssuer: 'A-B', cardLastFour: 'C' }),
      makeStmt({ cardIssuer: 'A', cardLastFour: 'B-C' })];
    const before = JSON.stringify(rows);
    const groups = groupStatementsByCard(rows);
    expect(groups.size).toBe(2);
    expect([...groups.values()]).toEqual([[rows[0]], [rows[1]]]);
    expect(JSON.stringify(rows)).toBe(before);
  });
});
