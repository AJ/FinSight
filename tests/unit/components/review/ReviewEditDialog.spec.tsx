import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ReviewEditDialog } from '@/components/review/ReviewEditDialog';
import { TransactionEditDialog } from '@/components/transactions/TransactionEditDialog';
import { makeTransaction } from '@tests/unit/factories';
import { Transaction } from '@/models/Transaction';
import { SourceType } from '@/models/SourceType';
import type { ReviewReason } from '@/lib/review/reviewReasons';
import '@/lib/categorization/categories';

// makeTransaction builds via fromExtracted: a subtype given with no `confidence`
// yields llmConfidence undefined; a subtype omitted yields defaultSubtype +
// llmConfidence 0. reviewReasons is layered on with cloneWith so each case controls
// exactly which reasons the dialog sees.
function makeTxn(opts: { subType?: string; type?: 'debit' | 'credit'; sourceType?: SourceType; reviewReasons?: ReviewReason[] }) {
  const t = makeTransaction({
    id: 't1',
    type: opts.type ?? 'debit',
    transactionSubType: opts.subType,
    sourceType: opts.sourceType ?? SourceType.Bank,
  });
  return t.cloneWith({ reviewReasons: opts.reviewReasons ?? [] });
}

function renderDialog(txn: ReturnType<typeof makeTxn>, onSave: (id: string, u: Record<string, unknown>) => void = () => {}) {
  return render(
    <ReviewEditDialog
      transaction={txn}
      open={true}
      onOpenChange={() => {}}
      onSave={onSave}
    />,
  );
}

describe.each(['review', 'saved'] as const)('%s required descriptions', mode => {
  it('blocks empty/whitespace drafts and permits a real correction without changing the original', () => {
    const transaction = makeTxn({ subType: 'purchase' });
    const before = transaction.toJSON();
    const onSave = vi.fn();
    const onSavedSave = vi.fn();
    render(mode === 'saved'
      ? <TransactionEditDialog mode="saved" transaction={transaction} open onOpenChange={() => {}} onSavedSave={onSavedSave} />
      : <ReviewEditDialog transaction={transaction} open onOpenChange={() => {}} onSave={onSave} />);
    for (const description of ['', ' \t ', '\u00a0']) {
      fireEvent.change(screen.getByLabelText('Description', { exact: true }), { target: { value: description } });
      expect(screen.getByLabelText('Description', { exact: true }).getAttribute('aria-invalid')).toBe('true');
      expect(screen.getByRole('alert').textContent).toBe('Enter a transaction description.');
      expect(screen.getByRole('button', { name: /^Save$/ }).hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    }
    expect(onSave).not.toHaveBeenCalled();
    expect(onSavedSave).not.toHaveBeenCalled();
    expect(transaction.toJSON()).toEqual(before);
    fireEvent.change(screen.getByLabelText('Description', { exact: true }), { target: { value: 'Corrected merchant reference' } });
    expect(screen.queryByText('Enter a transaction description.')).toBeNull();
    expect(screen.getByRole('button', { name: /^Save$/ }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    if (mode === 'saved') expect(onSavedSave).toHaveBeenCalledWith(expect.objectContaining({ description: 'Corrected merchant reference' }));
    else expect(onSave).toHaveBeenCalledWith('t1', expect.objectContaining({ description: 'Corrected merchant reference' }));
    expect(transaction.toJSON()).toEqual(before);
  });
});

describe('live accounting explanation', () => {
  it('updates from live choices, describes all three controls, and does not save on cancel', () => {
    const txn = makeTxn({ subType: 'purchase', sourceType: SourceType.CreditCard }).cloneWith({ category: 'groceries' });
    const before = txn.toJSON();
    const onSave = vi.fn();
    renderDialog(txn, onSave);
    expect(screen.getByText('Included in card spending. Does not affect bank cash flow.')).toBeTruthy();
    for (const id of ['edit-type', 'edit-subtype', 'edit-category']) {
      expect(document.getElementById(id)?.getAttribute('aria-describedby')).toBe('edit-accounting-treatment');
    }
    expect(document.getElementById('edit-accounting-treatment')?.getAttribute('aria-live')).toBe('polite');
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'credit' } });
    expect(screen.getByText('Select a subtype and category to see how this transaction affects totals.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Subtype'), { target: { value: 'debt' } });
    expect(screen.getByText('Select a category to see how this transaction affects totals.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'cc_bill_payment' } });
    expect(screen.getByText('Card bill payment received. Included in card activity, not spending, income or bank cash flow.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(txn.toJSON()).toEqual(before);
  });

  it('does not affirm an unresolved placeholder and requires both explicit selections', () => {
    renderDialog(makeTxn({ subType: 'income', type: 'credit', reviewReasons: ['classification_unresolved'] }));
    expect(screen.getByText('Select a subtype and category to see how this transaction affects totals.')).toBeTruthy();
    expect(screen.queryByText('Included in income and bank inflow.')).toBeNull();
    fireEvent.change(screen.getByLabelText('Subtype'), { target: { value: 'investment' } });
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'loans' } });
    expect(screen.getByText(/Repayment of money lent.*Any interest within this amount/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false);
  });

  it('describes an invalid saved combination as needing correction, not confirmed treatment', () => {
    renderDialog(makeTxn({ subType: 'charge' }).cloneWith({ category: 'other' }));
    expect(screen.getByText(/Choose a subtype and category allowed/)).toBeTruthy();
    expect(screen.queryByText('Included in spending and bank outflow.')).toBeNull();
  });
});

describe('unresolved purpose review', () => {
  it('displays the persisted model explanation and clears it on a valid manual classification', () => {
    const txn = makeTxn({ subType: 'income', type: 'credit', reviewReasons: ['classification_unresolved'] }).cloneWith({
      classificationIssue: { kind: 'unresolved', message: 'The statement does not identify the receipt purpose.' },
    });
    const onSave = vi.fn();
    renderDialog(txn, onSave);
    expect(screen.getByText(/Model explanation:.*receipt purpose/)).toBeTruthy();
    fireEvent.change(document.querySelector('#edit-subtype')!, { target: { value: 'investment' } });
    fireEvent.change(document.querySelector('#edit-category')!, { target: { value: 'loans' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave.mock.calls[0][1]).toHaveProperty('classificationIssue', undefined);
  });
  it('cancel preserves the decision; explicit selection clears it without rewriting extraction confidence', () => {
    const txn = makeTxn({ subType: 'income', type: 'credit', reviewReasons: ['classification_unresolved'] }).cloneWith({ llmConfidence: 0 });
    const onSave = vi.fn();
    renderDialog(txn, onSave);
    expect((document.querySelector('#edit-subtype') as HTMLSelectElement).value).toBe('');
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(document.querySelector('#edit-subtype')!, { target: { value: 'investment' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(txn.reviewReasons).toEqual(['classification_unresolved']);
    fireEvent.change(document.querySelector('#edit-subtype')!, { target: { value: 'investment' } });
    fireEvent.change(document.querySelector('#edit-category')!, { target: { value: 'loans' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const updated = Transaction.fromJSON({ ...txn.toJSON(), ...onSave.mock.calls[0][1] });
    expect(updated.reviewReasons).toEqual([]);
    expect(updated.categorizedBy).toBe('manual');
    expect(updated.llmConfidence).toBe(0);
    expect(updated.transactionSubType).toBe('investment');
    expect(updated.category.id).toBe('loans');
  });
});

describe('ReviewEditDialog (M:N cascade + validate-before-save)', () => {
  it.each([
    [SourceType.Bank, 'debit', ['cc_bill_payment', 'loans']],
    [SourceType.Bank, 'credit', ['loans']],
    [SourceType.CreditCard, 'debit', ['loans']],
    [SourceType.CreditCard, 'credit', ['cc_bill_payment', 'loans']],
  ] as const)('offers only permitted Debt categories for %s/%s', (sourceType, type, expected) => {
    renderDialog(makeTxn({ subType: 'debt', sourceType, type }));
    const category = document.querySelector('#edit-category') as HTMLSelectElement;
    expect(Array.from(category.options).map(option => option.value).filter(Boolean).sort()).toEqual([...expected]);
  });

  it('does not offer Income on card credits but retains Investment dividends', () => {
    renderDialog(makeTxn({ subType: 'debt', sourceType: SourceType.CreditCard, type: 'credit' }));
    const subtype = document.querySelector('#edit-subtype') as HTMLSelectElement;
    expect(Array.from(subtype.options).map(option => option.value)).not.toContain('income');
    fireEvent.change(subtype, { target: { value: 'investment' } });
    expect(Array.from((document.querySelector('#edit-category') as HTMLSelectElement).options).map(option => option.value))
      .toContain('dividends');
  });

  it('cancel retains a wrong card bill-payment classification; explicit purchase correction preserves direction', () => {
    const txn = makeTxn({ subType: 'debt', sourceType: SourceType.CreditCard, reviewReasons: ['invalid_subtype_category'] })
      .cloneWith({ category: 'cc_bill_payment', llmConfidence: 0.82 });
    const onSave = vi.fn();
    renderDialog(txn, onSave);
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    expect((document.querySelector('#edit-category') as HTMLSelectElement).value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(txn.category.id).toBe('cc_bill_payment');
    expect(txn.reviewReasons).toEqual(['invalid_subtype_category']);
    fireEvent.change(document.querySelector('#edit-subtype')!, { target: { value: 'purchase' } });
    fireEvent.change(document.querySelector('#edit-category')!, { target: { value: 'shopping' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const updated = Transaction.fromJSON({ ...txn.toJSON(), ...onSave.mock.calls[0][1] });
    expect(updated.reviewReasons).toEqual([]);
    expect(updated.transactionSubType).toBe('purchase');
    expect(updated.category.id).toBe('shopping');
    expect(updated.type).toBe(txn.type);
    expect(updated.amount).toBe(txn.amount);
    expect(updated.sourceType).toBe(txn.sourceType);
    expect(updated.llmConfidence).toBe(0.82);
  });
  it('saves credit Investment/Dividends and clears it when direction changes', () => {
    const onSave = vi.fn();
    renderDialog(makeTxn({ subType: 'income', type: 'credit' }), onSave);
    const subtype = document.querySelector('#edit-subtype') as HTMLSelectElement;
    const category = document.querySelector('#edit-category') as HTMLSelectElement;
    expect(Array.from(subtype.options).map(option => option.value)).toContain('investment');
    fireEvent.change(subtype, { target: { value: 'investment' } });
    expect(Array.from(category.options).map(option => option.value).filter(Boolean).sort())
      .toEqual(['dividends', 'investment', 'loans']);
    fireEvent.change(category, { target: { value: 'dividends' } });
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith('t1', expect.objectContaining({
      transactionSubType: 'investment', category: 'dividends',
    }));

    fireEvent.change(document.querySelector('#edit-type')!, { target: { value: 'debit' } });
    expect(subtype.value).toBe('');
    expect(category.value).toBe('');
    fireEvent.change(subtype, { target: { value: 'investment' } });
    expect(Array.from(category.options).map(option => option.value).filter(Boolean).sort())
      .toEqual(['investment', 'loans']);
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(category, { target: { value: 'loans' } });
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false);
  });

  it.each(['credit', 'debit'] as const)('saves Investment/Loans under %s', type => {
    const onSave = vi.fn();
    renderDialog(makeTxn({ subType: type === 'credit' ? 'income' : 'purchase', type }), onSave);
    fireEvent.change(document.querySelector('#edit-subtype')!, { target: { value: 'investment' } });
    fireEvent.change(document.querySelector('#edit-category')!, { target: { value: 'loans' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith('t1', expect.objectContaining({
      transactionSubType: 'investment', category: 'loans',
    }));
  });

  it('offers only categories valid under the subtype (M:N, spec §3.2)', () => {
    renderDialog(makeTxn({ subType: 'purchase', type: 'debit' }));
    const categorySelect = document.querySelector('#edit-category') as HTMLSelectElement;
    const ids = Array.from(categorySelect.options).map((o) => o.value).filter(Boolean);
    expect(ids).toContain('groceries');   // valid under purchase
    expect(ids).not.toContain('income');  // not valid under purchase
  });

  it('blanks subtype+category and shows the blocking reason for a classification-decision row (spec §6.3)', () => {
    renderDialog(makeTxn({ subType: 'purchase', reviewReasons: ['subtype_inferred'] }));
    // Validate-before-save surfaces the blocking reason(s) while they remain.
    expect(screen.getByText(/resolve before saving/i)).toBeTruthy();
    expect(screen.getByText(/subtype not confirmed/i)).toBeTruthy();
    const subtypeSelect = document.querySelector('#edit-subtype') as HTMLSelectElement;
    // Display blanked (forced selection); the underlying txn still carries 'purchase' for routing.
    expect(subtypeSelect.value).toBe('');
  });

  it('Save is disabled while a hard reason remains (validate-before-save, spec §6.3)', () => {
    renderDialog(makeTxn({ subType: 'purchase', reviewReasons: ['subtype_inferred'] }));
    // jest-dom is not configured (tests/unit/setup.ts) — use hasAttribute, not toBeDisabled.
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
  });

  it('Save stays disabled when a field is changed then reverted (net-diff dirty gate)', () => {
    // Dirty means the saved result would differ from the stored row — not "a field
    // was touched." Reverting a field to its original value is not a change, so Save
    // must stay disabled and the user cannot no-op save-and-close.
    renderDialog(makeTxn({ subType: 'purchase' }));
    const desc = document.querySelector('#edit-desc') as HTMLInputElement;
    const original = desc.value;
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(desc, { target: { value: 'temporary edit' } });
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false);
    fireEvent.change(desc, { target: { value: original } });
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
  });

  it('saving a resolved forced row clears low_confidence (row-own) and the hard reason', () => {
    const onSave = vi.fn();
    // subtype_inferred (hard) + low_confidence (advisory, row-own). Resolving the forced
    // selection drops the hard reason; the full-row review also clears low_confidence (§6.3).
    renderDialog(
      makeTxn({ subType: 'purchase', reviewReasons: ['subtype_inferred', 'low_confidence'] }),
      onSave,
    );
    fireEvent.change(document.querySelector('#edit-subtype')!, { target: { value: 'investment' } });
    fireEvent.change(document.querySelector('#edit-category')!, { target: { value: 'investment' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith('t1', expect.objectContaining({
      transactionSubType: 'investment',
      reviewReasons: [],                  // hard reason + low_confidence both cleared
           // inferred marker cleared on user confirmation
      categoryConfidence: undefined,      // stale categorizer confidence dropped on manual pick
    }));
  });

  it('persists non-row-fixable advisories (fingerprint_collision) through save', () => {
    const onSave = vi.fn();
    // fingerprint_collision is cross-row; editing this row cannot resolve it, so it persists.
    renderDialog(makeTxn({ subType: 'purchase', reviewReasons: ['fingerprint_collision'] }), onSave);
    // Trivial edit so the dirty gate allows save (no hard reason present).
    fireEvent.change(document.querySelector('#edit-desc')!, { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith('t1', expect.objectContaining({
      reviewReasons: ['fingerprint_collision'],
    }));
  });

  // --- Confidence readout (decision 8): 0-1 fields rendered as % ---
  it('shows category confidence without displaying the verification score', () => {
    const txn = makeTxn({ subType: 'purchase' }).cloneWith({
      verificationConfidence: 0.88,
      categoryConfidence: 0.6,
    });
    renderDialog(txn);
    expect(screen.queryByText(/Verification 88%/)).toBeNull();
    expect(screen.getByText(/Category 60%/)).toBeTruthy();
  });

  // --- Task 4: type change re-scopes subtype + category ---
  it('changing type blanks subtype and category (re-scope under new direction)', () => {
    // A type change re-scopes subtype (direction-bound) and category (subtype-bound).
    // Both reset so a stale subtype cannot silently become direction-invalid.
    renderDialog(makeTxn({ subType: 'purchase', type: 'debit' }));
    fireEvent.change(document.querySelector('#edit-type')!, { target: { value: 'credit' } });
    expect((document.querySelector('#edit-subtype') as HTMLSelectElement).value).toBe('');
    expect((document.querySelector('#edit-category') as HTMLSelectElement).value).toBe('');
  });

  // --- Task 5: banner expando caps at two visible reasons ---
  it('expando reveals all reasons, then collapses back on "Show less"', () => {
    const txn = makeTxn({
      subType: 'purchase',
      reviewReasons: ['subtype_inferred', 'low_confidence', 'fingerprint_collision'],
    });
    renderDialog(txn);
    // Third reason hidden initially (banner caps at two, offers "+N more").
    expect(screen.queryByText(/keep both or remove one/i)).toBeNull();
    const moreBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      /\+1 more/i.test(b.textContent || ''),
    )!;
    expect(moreBtn).toBeTruthy();
    fireEvent.click(moreBtn);
    // After expand: the duplicate hint surfaces, "+1 more" is gone, and a "Show less"
    // affordance appears (the toggle stays mounted while >2 reasons exist).
    expect(screen.getByText(/keep both or remove one/i)).toBeTruthy();
    expect(screen.queryByText(/\+1 more/i)).toBeNull();
    const lessBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      /show less/i.test(b.textContent || ''),
    )!;
    expect(lessBtn).toBeTruthy();
    // Collapsing hides the third reason again and brings back "+1 more".
    fireEvent.click(lessBtn);
    expect(screen.queryByText(/keep both or remove one/i)).toBeNull();
    expect(
      Array.from(document.querySelectorAll('button')).some((b) => /\+1 more/i.test(b.textContent || '')),
    ).toBe(true);
  });

  it('does not render the toggle when there are two or fewer reasons', () => {
    // The toggle is gated on allReasons.length > 2: with exactly two (or one) reasons
    // there is nothing to expand, so neither "+N more" nor "Show less" should appear.
    renderDialog(makeTxn({ subType: 'purchase', reviewReasons: ['low_confidence', 'fingerprint_collision'] }));
    const toggle = Array.from(document.querySelectorAll('button')).find((b) =>
      /more|show less/i.test(b.textContent || ''),
    );
    expect(toggle).toBeUndefined();
  });

  // --- Task 4: date-window validity drives the field border ---
  it('an out-of-range date marks the field invalid (date-window border)', () => {
    renderDialog(makeTxn({ subType: 'purchase' }));
    const dateInput = document.querySelector('#edit-date') as HTMLInputElement;
    // 2520 parses to a valid Date but falls outside [2000-01-01, today].
    fireEvent.change(dateInput, { target: { value: '2520-01-01' } });
    expect(dateInput.getAttribute('aria-invalid')).toBe('true');
  });

  it('a valid in-range date keeps the field marked valid', () => {
    renderDialog(makeTxn({ subType: 'purchase' }));
    const dateInput = document.querySelector('#edit-date') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2024-06-15' } });
    // The attr is always emitted (we pass aria-invalid explicitly); valid → "false".
    expect(dateInput.getAttribute('aria-invalid')).toBe('false');
  });

  // --- parseFormDate null branch: clearing the date must not commit a null ---
  it('clearing the date is a no-op (null parse commits nothing, no false dirty state)', () => {
    renderDialog(makeTxn({ subType: 'purchase' }));
    const dateInput = document.querySelector('#edit-date') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '' } });
    // parseFormDate('') → null → set never called → form.date stays the original,
    // so the dirty gate is unaffected and Save remains disabled.
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
  });
});
