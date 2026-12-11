import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {addDays, sheetInput} from '../dist/quote-sheet.js';

test('validity defaults count calendar days across month ends', () => {
  assert.equal(addDays('2026-12-28', 7), '2027-01-04');
  assert.equal(addDays('2026-12-10', 0), '2026-12-10');
});

test('terms are one per line, empty means the default terms, and checkboxes are strict booleans', () => {
  const out = sheetInput({customer: '合成客户', terms: ' 条款一 \n\n条款二\n', accept_pending: 'on', confirm_validity: true});
  assert.deepEqual(out.terms, ['条款一', '条款二']);
  assert.equal(out.accept_pending, false, 'only a real true acknowledges');
  assert.equal(out.confirm_validity, true);
  assert.equal('terms' in sheetInput({terms: '  \n '}), false);
  assert.equal('number' in sheetInput({}), false);
  assert.equal(sheetInput({number: 'Q20261210-ABC123'}).number, 'Q20261210-ABC123');
});

test('the sheet is written with textContent and never sent anywhere but the local quote route', () => {
  const source = readFileSync(new URL('../dist/quote-sheet.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML/);
  assert.deepEqual([...source.matchAll(/fetch\('([^']+)'/g)].map(m => m[1]), ['/rate-books/']);
});
