import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  blockResourcesSchema,
  clickByDescriptionSchema,
  clickSchema,
  fillFormSchema,
  interceptRequestSchema,
  navigateSchema,
  querySelectorAllSchema,
  screenshotSchema,
  scrollSchema,
  selectOptionSchema,
  typeSchema,
  uploadFileSchema,
  waitForNavigationSchema,
  waitForResponseSchema,
  waitForSelectorSchema,
} from '../utils/schemas';

const cases: Array<[tool: string, schema: z.ZodType, good: object[], bad: object[]]> = [
  [
    'navigate',
    navigateSchema,
    [
      { url: 'https://site.test' },
      { url: 'about:blank' },
      { url: 'data:text/html,x' },
      { url: 'chrome-extension://id/page.html' },
    ],
    [{ url: '' }, { url: 'site.test' }, { url: '/path' }, { url: '1http://x' }],
  ],
  [
    'wait_for_navigation',
    waitForNavigationSchema,
    [{}, { timeout: 0 }],
    [{ timeout: -1 }, { timeout: 1.5 }],
  ],
  [
    'wait_for_selector',
    waitForSelectorSchema,
    [{ selector: 'a', timeout: 0 }],
    [{ selector: 'a', timeout: -1 }],
  ],
  [
    'click',
    clickSchema,
    [{ selector: 'a', clickCount: 1 }],
    [
      { selector: 'a', clickCount: 0 },
      { selector: 'a', clickCount: 1.5 },
    ],
  ],
  [
    'type',
    typeSchema,
    [{ selector: 'a', text: '', delay: 0 }],
    [{ selector: 'a', text: '', delay: -1 }],
  ],
  [
    'select_option',
    selectOptionSchema,
    [
      { selector: 'a', value: '' },
      { selector: 'a', label: 'L' },
      { selector: 'a', index: 0 },
    ],
    [{ selector: 'a' }, { selector: 'a', index: -1 }],
  ],
  ['scroll', scrollSchema, [{ direction: 'up', amount: 0 }], [{ direction: 'up', amount: -1 }]],
  [
    'fill_form',
    fillFormSchema,
    [{ fields: { name: 'x', agree: true, tags: ['a'] } }],
    [{ fields: { age: 5 } }],
  ],
  [
    'upload_file',
    uploadFileSchema,
    [{ selector: 'a', filePaths: ['f'] }],
    [
      { selector: 'a', filePaths: [] },
      { selector: 'a', filePaths: [''] },
    ],
  ],
  [
    'query_selector_all',
    querySelectorAllSchema,
    [{ selector: 'a', limit: 0 }],
    [{ selector: 'a', limit: -1 }],
  ],
  [
    'screenshot',
    screenshotSchema,
    [{ quality: 0 }, { quality: 100 }],
    [{ quality: -1 }, { quality: 101 }],
  ],
  [
    'click_by_description',
    clickByDescriptionSchema,
    [{ description: 'x', index: 0 }],
    [{ description: 'x', index: -1 }],
  ],
  [
    'intercept_request',
    interceptRequestSchema,
    [{ urlPattern: '*', action: 'block' }],
    [{ urlPattern: '', action: 'block' }],
  ],
  ['wait_for_response', waitForResponseSchema, [{ urlPattern: 'x' }], [{ urlPattern: '' }]],
  ['block_resources', blockResourcesSchema, [{ types: ['font'] }], [{ types: [] }]],
];

describe('the parameters of browser tools', () => {
  it.each(cases)(
    'browser_%s takes the values Playwright can use only',
    (_tool, schema, good, bad) => {
      for (const input of good) expect(schema.safeParse(input)).toMatchObject({ success: true });
      for (const input of bad) {
        expect([input, schema.safeParse(input).success]).toEqual([input, false]);
      }
    }
  );

  it('tells a model what is wrong where the type does not', () => {
    const message = (schema: z.ZodType, input: object) =>
      schema.safeParse(input).error?.issues[0]?.message;
    expect(message(navigateSchema, { url: 'site.test' })).toContain('must start with a scheme');
    expect(message(selectOptionSchema, { selector: 'a' })).toBe(
      'At least one of value, label, or index is required'
    );
  });
});
