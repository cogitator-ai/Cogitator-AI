import { describe, expect, it } from 'vitest';
import type { Page } from 'playwright';
import { findFormField, smartSelect } from '../utils/selectors';
import { FakePage } from './fake-page';

const pageWith = (...selectors: string[]) =>
  new FakePage(Object.fromEntries(selectors.map((selector) => [selector, 2]))) as unknown as Page;

describe('smartSelect', () => {
  it.each([
    ['#main', ['#main', 'text:#main'], '#main'],
    ['//div[1]', ['xpath=//div[1]', 'text://div[1]'], 'xpath=//div[1]'],
    ['(//div)[1]', ['xpath=(//div)[1]'], 'xpath=(//div)[1]'],
    ['Submit order', ['text:Submit order', 'xpath=Submit order'], 'text:Submit order'],
    ['Buy now!', ['text:Buy now!'], 'text:Buy now!'],
  ])('takes %s among %j as %s', async (identifier, present, expected) => {
    expect(String(await smartSelect(pageWith(...present), identifier))).toBe(`${expected}[0]`);
  });

  it('finds nothing where nothing matches', async () => {
    expect(await smartSelect(pageWith(), '//nothing')).toBeNull();
  });
});

describe('findFormField', () => {
  const ways = [
    'input[name="Email"]',
    'input[placeholder="Email"]',
    'input[aria-label="Email"]',
    'textarea[name="Email"]',
    'textarea[placeholder="Email"]',
    'select[name="Email"]',
    'label:text-is("Email") input',
    'label:text-is("Email") textarea',
    'label:text-is("Email") select',
    'label:Email',
  ];

  it.each(ways.map((way, i) => [way, ways.slice(i)] as const))(
    'finds a field by %s before the ways after it',
    async (way, present) => {
      expect(String(await findFormField(pageWith(...present), 'Email'))).toBe(`${way}[0]`);
    }
  );

  it('finds nothing where nothing matches', async () => {
    expect(await findFormField(pageWith(), 'Email')).toBeNull();
  });

  it.each([
    ['say "hi"', 'say \\"hi\\"'],
    ['C:\\dir', 'C:\\\\dir'],
    ['two\nlines\t\u007f', 'two\\a lines\\9 \\7f '],
    ['Имя 😀', 'Имя 😀'],
  ])('keeps the label %j inside the selector', async (label, escaped) => {
    const selector = `input[name="${escaped}"]`;
    expect(String(await findFormField(pageWith(selector), label))).toBe(`${selector}[0]`);
  });
});
