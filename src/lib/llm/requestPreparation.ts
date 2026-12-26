import { estimateRequestBudget, type BudgetRequest } from './contextWindow';

const MAX_PREVIOUS_OUTPUT_CHARS = 2048;
const MAX_VALIDATION_FEEDBACK_CHARS = 4096;

interface ExtractionRequest extends Omit<BudgetRequest, 'messages'> {
  systemPrompt: string;
  prompt: string;
  feedback?: { errors: readonly string[]; previousOutput: string; attempt: number };
}

/** Prepare the prompt and the cap used to send it. Feedback competes only for
 * input space left after the complete answer has been reserved. */
export function prepareExtractionRequest({ systemPrompt, prompt, feedback, ...limits }: ExtractionRequest) {
  const prepare = (userPrompt: string) => ({
    systemPrompt,
    prompt: userPrompt,
    budget: estimateRequestBudget({
      ...limits,
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    }),
  });
  if (!feedback) return prepare(prompt);

  const strictness = feedback.attempt >= 3
    ? 'Return ONLY the minimal valid JSON structure. No extra fields. No text outside JSON.'
    : 'Fix ALL errors listed above. Return ONLY valid JSON.';
  const build = (errors: string, previous = '') => prepare(
    `${prompt}${previous}\n\nVALIDATION ERRORS TO FIX:\n${errors}\n${strictness}`,
  );
  const compact = prepare(`${prompt}\n\nPrevious answer failed validation. Re-read the source. Return valid JSON.`);
  let errors = '';
  let best = compact;
  let omitted = false;
  for (const error of new Set(feedback.errors)) {
    if (!error.trim()) continue;
    const next = `${errors}${errors ? '\n' : ''}- ${error}`;
    if (next.length <= MAX_VALIDATION_FEEDBACK_CHARS) {
      const candidate = build(next);
      if (candidate.budget.status !== 'does-not-fit') {
        errors = next;
        best = candidate;
        continue;
      }
    }
    omitted = true;
  }

  // A rejected compact request is returned to the caller for normal recovery.
  // Do not resend the unmodified request just to fit an attempt.
  if (omitted || !errors || !feedback.previousOutput || best.budget.status === 'does-not-fit') return best;

  const { previousOutput } = feedback;
  if (previousOutput.length <= MAX_PREVIOUS_OUTPUT_CHARS) {
    const full = build(errors, `\n\nPREVIOUS OUTPUT (INVALID):\n${previousOutput}`);
    if (full.budget.status !== 'does-not-fit') return full;
  }
  let lower = 1;
  let upper = Math.min(MAX_PREVIOUS_OUTPUT_CHARS, previousOutput.length - 1);
  while (lower <= upper) {
    const length = Math.floor((lower + upper) / 2);
    const excerpt = `[…truncated…]\n${previousOutput.slice(-length)}`;
    const candidate = build(errors, `\n\nPREVIOUS OUTPUT (INVALID):\n${excerpt}`);
    if (candidate.budget.status === 'does-not-fit') upper = length - 1;
    else {
      best = candidate;
      lower = length + 1;
    }
  }
  return best;
}
