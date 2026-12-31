import { describe, it, expect } from 'vitest';
import { createExtractionDiagnostics, describeValidationMessages } from '@/lib/parsers/extractionDiagnostics';
import { diagnosticHeaders } from '@/lib/llm/requestDiagnostics';

describe('extraction diagnostic identity', () => {
  it('keeps both parents when joining sections and retains the recovery reason', () => {
    const d = createExtractionDiagnostics('bank_transactions', 'run');
    const first = { startLine: 0, endLine: 20 };
    const second = { startLine: 16, endLine: 39 };
    const split = d.derive(second, [{ startLine: 16, endLine: 60 }], 'preflight-budget-split');
    const combined = d.derive({ startLine: 0, endLine: 39 }, [first, second], 'pending ranges combined');
    expect(combined.parentWorkIds).toEqual([d.identify(first).workId, split.workId]);
    expect(combined.cause).toBe('preflight-budget-split');
    expect(combined.parentWorkIds).not.toContain(combined.workId);
  });

  it('does not rewrite transaction-like text inside an extracted description', () => {
    const detail = 'description "TESTSHOP Transaction[0]||ref" contains a delimiter';
    expect(describeValidationMessages(['Transaction[1]: ' + detail, detail], [{}, { sourceLine: 8 }]))
      .toEqual(['Returned transaction 2 (reported source line 8; association unverified): ' + detail, detail]);
  });
  it('retains parent lineage and recovery cause through selection, without changing ranges', () => {
    const diagnostics = createExtractionDiagnostics('cc_transactions', 'run-test');
    const root = { startLine: 0, endLine: 79 };
    const child = { startLine: 38, endLine: 79 };
    const selected = { startLine: 38, endLine: 60 };
    const rootTrace = diagnostics.identify(root);
    const childTrace = diagnostics.derive(child, [root], 'output-truncation-split');
    const trace = diagnostics.derive(selected, [child], 'selected request range');
    expect(trace).toMatchObject({ runId: 'run-test', cause: 'output-truncation-split', sourceStartLine: 39, sourceEndLine: 61 });
    expect(childTrace.parentWorkIds).toEqual([rootTrace.workId]);
    expect(trace.parentWorkIds).toEqual([childTrace.workId]);
    expect(diagnostics.identify(selected)).toEqual(trace);
    expect(root).toEqual({ startLine: 0, endLine: 79 });
  });

  it('distinguishes returned array positions from unverified source references without changing feedback', () => {
    const original = ['Transaction[0]: bad date', 'Transaction[1]: bad amount', 'Transaction[2]: invalid'];
    const rendered = describeValidationMessages(original, { transactions: [{ sourceLine: 81 }, {}, { sourceLine: -1 }] });
    expect(rendered).toEqual([
      'Returned transaction 1 (reported source line 81; association unverified): bad date',
      'Returned transaction 2 (source line missing): bad amount',
      'Returned transaction 3 (reported source line invalid): invalid',
    ]);
    expect(original[0]).toBe('Transaction[0]: bad date');
  });

  it('adds headers by default for traced requests and encodes values without putting source content on the wire', () => {
    expect(diagnosticHeaders()).toEqual({});
    const headers = diagnosticHeaders({ stage: 'cc_transactions', workId: 'w', generationId: 'w:1',
      attempt: 1, cause: 'preflight-budget-split', parentWorkIds: ['parent'], requestId: 'w:1:1', transportAttempt: 1,
      runId: 'run\r\nInjected: true' });
    expect(headers['X-Extraction-Cause']).toBe('preflight-budget-split');
    expect(headers['X-Extraction-Parent']).toBe('parent');
    expect(headers['X-Import-Run']).not.toContain('\n');
    expect(new Headers(headers).get('X-Extraction-Generation')).toBe('w%3A1');
  });
});
