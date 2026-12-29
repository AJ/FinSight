import { expect, test, type Page } from '@playwright/test';
import { jsPDF } from 'jspdf';
import { mockCategorizationAPI, setupTestContext } from './helpers/e2eHelpers';
import { getReviewSessionTransactions } from '../utils/storageHelpers';

declare global {
  interface Window { holdOperation(): Promise<void> }
}

const csv = 'tests/fixtures/duplicate-bank-import.csv';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const cancel = (page: Page) => page.getByRole('dialog', { name: 'Cancel Processing?' });
const upload = (page: Page) => page.getByRole('dialog', { name: 'Upload Statement' });

test.beforeEach(async ({ context, page }) => {
  await setupTestContext(context);
  await mockCategorizationAPI(context);
  await page.addInitScript(() => {
    const frame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = fn => document.documentElement?.hasAttribute('data-pause-frames') ? 0 : frame(fn);
  });
  await page.goto('/');
  await button(page, 'Upload').click();
  await expect(page.locator('#file-upload')).toHaveCount(1);
});

async function chooseBank(page: Page) {
  await page.locator('#bank-statement').click();
  await button(page, 'Continue').click();
}

test('keyboard and mouse open one chooser per action, including the browse area', async ({ page }) => {
  const select = button(page, 'Select File');
  const area = page.getByText(/Drag and drop your file here/);
  let count = 0;
  page.on('filechooser', () => count++);
  for (const action of ['area', 'button', 'Enter', 'Space']) {
    const before = count;
    if (action === 'Enter' || action === 'Space') {
      await button(page, 'Close upload dialog').focus();
      for (let i = 0; i < 6 && !(await select.evaluate(el => el === document.activeElement)); i++) {
        await page.keyboard.press('Tab');
      }
      await expect(select).toBeFocused();
    }
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 4000 }),
      action === 'area' ? area.click() : action === 'button' ? select.click() : page.keyboard.press(action),
    ]);
    await chooser.setFiles(csv);
    await expect(page.locator('#bank-statement')).toBeVisible();
    expect(count).toBe(before + 1);
    await button(page, 'Cancel').click();
    await expect(page.locator('#bank-statement')).toHaveCount(0);
  }
});

for (const outcome of ['type choice', 'hash failure', 'review'] as const) {
  test(`cancel prompt expires when the operation ends in ${outcome}`, async ({ page }) => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    await page.exposeFunction('holdOperation', async () => { entered = true; await held; });
    if (outcome === 'review') {
      await page.route('**/v1/chat/completions', async route => {
        entered = true;
        await held;
        await route.fallback();
      });
    } else {
      await page.evaluate(fail => {
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        crypto.subtle.digest = async (...args) => {
          const result = await digest(...args);
          await window.holdOperation();
          if (fail) throw new Error('Hash unavailable');
          return result;
        };
      }, outcome === 'hash failure');
    }
    await page.locator('#file-upload').setInputFiles(csv);
    if (outcome === 'review') await chooseBank(page);
    await expect.poll(() => entered).toBe(true);
    await button(page, 'Close upload dialog').click();
    await expect(cancel(page)).toBeVisible();
    release();
    await expect(cancel(page)).toHaveCount(0);
    if (outcome === 'review') {
      await expect(page).toHaveURL(/\/review$/);
      expect(await getReviewSessionTransactions(page)).toHaveLength(2);
    } else if (outcome === 'type choice') {
      await expect(page.locator('#bank-statement')).toBeVisible();
      await chooseBank(page);
      await expect(page).toHaveURL(/\/review$/);
    } else {
      await expect(upload(page).getByRole('alert')).toContainText('Hash unavailable');
      await expect(page.locator('#file-upload')).toHaveCount(1);
    }
  });
}

for (const spelling of ['canceled', 'cancelled']) {
  test(`a provider failure containing ${spelling} stays visible`, async ({ page }) => {
    const message = 'Request ' + spelling + ' by provider';
    await page.route('**/v1/chat/completions', route => route.fulfill({ status: 401, json: { error: { message } } }));
    await page.locator('#file-upload').setInputFiles('tests/fixtures/import-bank-statement.pdf');
    await chooseBank(page);
    await expect(upload(page).getByRole('alert')).toContainText(message);
    expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  });
}

test('failed review lookup explains the problem outside the type dialog and permits retry', async ({ page }) => {
  await page.evaluate(() => {
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function(key) {
      if (key === 'review-session-v1') {
        Storage.prototype.getItem = read;
        throw new DOMException('Denied', 'SecurityError');
      }
      return read.call(this, key);
    };
  });
  await page.locator('#file-upload').setInputFiles(csv);
  await chooseBank(page);
  await expect(upload(page).getByRole('alert')).toContainText('Could not check for an unfinished review');
  await expect(page.locator('#bank-statement')).toHaveCount(0);
  await page.locator('#file-upload').setInputFiles(csv);
  await chooseBank(page);
  await expect(page).toHaveURL(/\/review$/);
});

for (const incomplete of [false, true]) {
  test(`a blocked Chat write cannot interrupt Review (incomplete=${incomplete})`, async ({ page }) => {
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === 'chat-storage') throw new DOMException('Chat write denied', 'QuotaExceededError');
        write.call(this, key, value);
      };
    });
    const base = await page.evaluate(() => JSON.parse(localStorage.getItem('settings-storage')!).state.currency?.code ?? 'INR');
    const amount = base === 'USD' ? 'EUR' : 'USD';
    const body = 'Date,Description,Debit,Credit\n2025-10-03,CAFE,' + amount + ' 20.00,\n'
      + (incomplete ? '2025-10-04,SHOP,oops,' : '');
    await page.locator('#file-upload').setInputFiles({ name: 'foreign.csv', mimeType: 'text/csv', buffer: Buffer.from(body) });
    await chooseBank(page);
    await expect(page).toHaveURL(/\/review$/);
    await expect(page.getByText('Extraction incomplete', { exact: true })).toHaveCount(incomplete ? 1 : 0);
    expect((await getReviewSessionTransactions(page))[0].localCurrency).toMatchObject({ code: amount });
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('settings-storage')!).state.currency?.code ?? 'INR')).toBe(base);
  });
}

test('an error restores file selection even while animation frames are suspended', async ({ page }) => {
  const pdf = new jsPDF();
  pdf.rect(15, 15, 50, 20);
  await page.locator('#file-upload').setInputFiles({
    name: 'graphic.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf.output('arraybuffer')),
  });
  // Hold the reader until the processing view is mounted, then simulate a background tab.
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function() {
      const data = await read.call(this);
      await new Promise<void>(resolve => {
        const check = () => {
          if (document.body.innerText.includes('Extracting text from document')) resolve();
          else requestAnimationFrame(check);
        };
        check();
      });
      File.prototype.arrayBuffer = read;
      document.documentElement.setAttribute('data-pause-frames', '');
      return data;
    };
  });
  await chooseBank(page);
  await expect(upload(page).getByRole('alert')).toContainText('No text found');
  await expect(page.locator('#file-upload')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.hasAttribute('data-pause-frames'))).toBe(true);
  await expect(page.getByText('Extracting text from document...')).toHaveCount(0);
});

test('a failed draft write keeps Upload usable and never advertises a saved review', async ({ page }) => {
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'review-session-v1') {
        Storage.prototype.setItem = write;
        throw new DOMException('No room for review', 'QuotaExceededError');
      }
      write.call(this, key, value);
    };
  });
  await page.locator('#file-upload').setInputFiles(csv);
  await chooseBank(page);
  await expect(upload(page).getByRole('alert')).toContainText('No room for review');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText('Statement processed successfully')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('review-session-v1'))).toBeNull();
  await page.locator('#file-upload').setInputFiles(csv);
  await chooseBank(page);
  await expect(page).toHaveURL(/\/review$/);
  expect(await getReviewSessionTransactions(page)).toHaveLength(2);
});

test('reselecting the same rejected file checks it again', async ({ page }) => {
  const input = page.locator('#file-upload');
  for (let attempt = 0; attempt < 2; attempt++) {
    const rejected = page.waitForEvent('dialog').then(async dialog => {
      const message = dialog.message();
      await dialog.accept();
      return message;
    });
    await input.setInputFiles({ name: 'invalid.txt', mimeType: 'text/plain', buffer: Buffer.from('sample') });
    expect(await rejected).toContain('Please upload a valid file');
    await expect(input).toHaveValue('');
    await expect(page.locator('#bank-statement')).toHaveCount(0);
  }
});
