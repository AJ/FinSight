import { test, expect, type Page } from '@playwright/test';
import * as path from 'node:path';
import { setupTestContext, uploadFile } from './helpers/e2eHelpers';
import { installLLMBoundary } from '../mocks/browserLlmBoundary';

// This describes the already built app, independently of the Playwright process.
const expectSensitiveLogging = process.env.EXPECT_SENSITIVE_LOGGING === 'true';
const sensitiveReviewSessionMarker = 'PRIVATE_REVIEW_SESSION_MARKER';
const sensitiveModelResponseMarker = 'PRIVATE_MODEL_RESPONSE_MARKER';

function collectConsole(page: Page) {
  // The text preview may omit a nested excerpt. Read the original arguments
  // while their page is still open, before testing for unintended output.
  const entries: Promise<{ text: string; args: unknown[] }>[] = [];
  page.on('console', message => {
    entries.push(Promise.all(message.args().map(arg => arg.jsonValue()))
      .then(args => ({ text: message.text(), args })));
  });
  return () => Promise.all(entries);
}

test('unreadable Review draft logs recovery and gates its saved excerpt', async ({ context, page }) => {
  await setupTestContext(context);
  await page.goto('/');
  const invalidDraft = sensitiveReviewSessionMarker.padEnd(100, '.') + 'AFTER_EXCERPT';
  await page.evaluate(value => sessionStorage.setItem('review-session-v1', value), invalidDraft);
  const readConsole = collectConsole(page);
  await page.goto('/review');
  const recovery = 'Could not restore the pending import. Cleared the saved Review session.';
  await expect.poll(async () => (await readConsole()).some(entry => entry.args.includes(recovery))).toBe(true);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();

  const messages = await readConsole();
  const details = messages.filter(entry => entry.args.includes('Review session restore details'));
  expect(details).toHaveLength(expectSensitiveLogging ? 1 : 0);
  expect(JSON.stringify(messages).includes(sensitiveReviewSessionMarker)).toBe(expectSensitiveLogging);
  if (expectSensitiveLogging) {
    expect(details[0].args[2]).toMatchObject({ excerpt: invalidDraft.slice(0, 100) });
  }
  await page.reload();
  await expect(page.getByRole('navigation').first()).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  expect((await readConsole()).filter(entry => entry.args.includes(recovery))).toHaveLength(1);
});

test('unreadable statement-type reply logs manual selection and gates the raw reply', async ({ context, page }) => {
  await setupTestContext(context);
  const requests: string[] = [];
  await installLLMBoundary(page, stage => {
    requests.push(stage);
    if (stage !== 'typeDetection') throw new Error('Unexpected extraction before manual selection: ' + stage);
    return sensitiveModelResponseMarker;
  }, 16_384);
  const readConsole = collectConsole(page);
  await page.goto('/');
  await uploadFile(page, path.resolve('tests/fixtures/import-bank-statement.pdf'), { statementType: 'auto' });
  await expect(page.getByText("Couldn't determine the statement type automatically — please select it.")).toBeVisible();
  expect(requests).toEqual(['typeDetection']);
  const messages = await readConsole();
  expect(messages.some(entry => entry.args.includes(
    "Could not read the model's statement-type response; manual selection required."))).toBe(true);
  const details = messages.filter(entry => entry.args.includes('Raw statement-type response'));
  expect(details).toHaveLength(expectSensitiveLogging ? 1 : 0);
  expect(JSON.stringify(messages).includes(sensitiveModelResponseMarker)).toBe(expectSensitiveLogging);
  if (expectSensitiveLogging) expect(details[0].args[2]).toBe(sensitiveModelResponseMarker);
});
