'use client';

import type { ComponentProps } from 'react';

type Props = Omit<ComponentProps<'input'>, 'value' | 'onChange' | 'type' | 'inputMode' | 'pattern' | 'min' | 'step'> & {
  value: number | string;
  onValueChange: (amount: number | string) => void;
};

/** Pass invalid text through unchanged for correction. Dropping a decimal
 * separator while typing would turn 12.50 into a valid budget of 1250. */
export function WholeBudgetInput({ value, onValueChange, ...props }: Props) {
  return <input {...props} type="text" inputMode="numeric" pattern="[0-9]*" value={value || ''}
    onChange={event => {
      const text = event.target.value;
      if (text === '') onValueChange(0);
      else if (/^[0-9]+$/.test(text) && Number.isSafeInteger(Number(text))) onValueChange(Number(text));
      else onValueChange(text);
    }} />;
}

export function invalidBudgetText(text: string) {
  if (/^[0-9]+$/.test(text)) return 'This amount is too large.';
  if (text.startsWith('-')) return 'Enter zero or a positive amount.';
  return 'Use whole numbers only.';
}
