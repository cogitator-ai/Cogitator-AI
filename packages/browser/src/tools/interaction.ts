import type { Locator, Page } from 'playwright';
import { tool, toolset } from '@cogitator-ai/core';
import type { BrowserSession } from '../session';
import { humanLikeClick, humanLikeHover, humanLikeScroll } from '../stealth/human-like';
import { humanTypingDelay, usesHumanLikeMouse, usesHumanLikeTyping } from '../utils/human-mode';
import { isWithin } from '../utils/paths';
import { wholeLabel, wholeWords } from '../utils/words';
import {
  clickSchema,
  typeSchema,
  selectOptionSchema,
  hoverSchema,
  scrollSchema,
  pressKeySchema,
  dragAndDropSchema,
  fillFormSchema,
  uploadFileSchema,
  type ClickInput,
  type TypeInput,
  type SelectOptionInput,
  type HoverInput,
  type ScrollInput,
  type PressKeyInput,
  type DragAndDropInput,
  type FillFormInput,
  type UploadFileInput,
} from '../utils/schemas';

export function createClickTool(session: BrowserSession) {
  return tool({
    name: 'browser_click',
    description: 'Click an element on the page by CSS selector.',
    category: 'web' as const,
    tags: ['browser', 'interaction'],
    parameters: clickSchema,
    execute: async (params: ClickInput) => {
      const page = session.page;
      const options = {
        button: params.button,
        clickCount: params.clickCount,
        position: params.position,
      };
      if (usesHumanLikeMouse(session)) {
        await humanLikeClick(page, params.selector, options);
      } else {
        await page.click(params.selector, options);
      }
      return { clicked: true };
    },
  });
}

export function createTypeTool(session: BrowserSession) {
  return tool({
    name: 'browser_type',
    description:
      'Type text into an input element. Uses fill() for instant input or type() for keystroke simulation.',
    category: 'web' as const,
    tags: ['browser', 'interaction'],
    parameters: typeSchema,
    execute: async (params: TypeInput) => {
      const page = session.page;
      const useStealthDelay = !params.delay && usesHumanLikeTyping(session);

      if (useStealthDelay || (params.clearFirst && params.delay)) {
        await page.fill(params.selector, '');
      }

      if (params.delay) {
        await page.type(params.selector, params.text, { delay: params.delay });
      } else if (useStealthDelay) {
        await page.type(params.selector, params.text, { delay: humanTypingDelay() });
      } else {
        await page.fill(params.selector, params.text);
      }
      return { typed: true };
    },
  });
}

export function createSelectOptionTool(session: BrowserSession) {
  return tool({
    name: 'browser_select_option',
    description: 'Select an option from a <select> element by value, label, or index.',
    category: 'web' as const,
    tags: ['browser', 'interaction'],
    parameters: selectOptionSchema,
    execute: async (params: SelectOptionInput) => {
      const page = session.page;
      const opts: { value?: string; label?: string; index?: number } = {};
      if (params.value !== undefined) opts.value = params.value;
      if (params.label !== undefined) opts.label = params.label;
      if (params.index !== undefined) opts.index = params.index;
      const selected = await page.selectOption(params.selector, opts);
      return { selected };
    },
  });
}

export function createHoverTool(session: BrowserSession) {
  return tool({
    name: 'browser_hover',
    description: 'Hover over an element on the page.',
    category: 'web' as const,
    tags: ['browser', 'interaction'],
    parameters: hoverSchema,
    execute: async (params: HoverInput) => {
      const page = session.page;
      if (usesHumanLikeMouse(session)) {
        await humanLikeHover(page, params.selector, { position: params.position });
      } else {
        await page.hover(params.selector, { position: params.position });
      }
      return { hovered: true };
    },
  });
}

export function createScrollTool(session: BrowserSession) {
  return tool({
    name: 'browser_scroll',
    description: 'Scroll the page or a specific element in any direction.',
    category: 'web' as const,
    tags: ['browser', 'interaction'],
    parameters: scrollSchema,
    execute: async (params: ScrollInput) => {
      const page = session.page;
      const amount = params.amount ?? 500;
      const deltas = {
        up: { x: 0, y: -amount },
        down: { x: 0, y: amount },
        left: { x: -amount, y: 0 },
        right: { x: amount, y: 0 },
      };
      const { x, y } = deltas[params.direction];

      if (usesHumanLikeMouse(session)) {
        if (params.selector) {
          await humanLikeHover(page, params.selector);
        }
        await humanLikeScroll(page, params.direction, amount);
      } else if (params.selector) {
        await page
          .locator(params.selector)
          .evaluate((el: Element, d: { x: number; y: number }) => el.scrollBy(d.x, d.y), { x, y });
      } else {
        await page.evaluate((d: { x: number; y: number }) => window.scrollBy(d.x, d.y), { x, y });
      }
      return { scrolled: true };
    },
  });
}

export function createPressKeyTool(session: BrowserSession) {
  return tool({
    name: 'browser_press_key',
    description: 'Press a keyboard key, optionally with modifier keys.',
    category: 'web' as const,
    tags: ['browser', 'interaction'],
    parameters: pressKeySchema,
    execute: async (params: PressKeyInput) => {
      const page = session.page;
      let keyCombo = params.key;
      if (params.modifiers?.length) {
        keyCombo = [...params.modifiers, params.key].join('+');
      }
      await page.keyboard.press(keyCombo);
      return { pressed: true };
    },
  });
}

export function createDragAndDropTool(session: BrowserSession) {
  return tool({
    name: 'browser_drag_and_drop',
    description: 'Drag an element and drop it onto another element.',
    category: 'web' as const,
    tags: ['browser', 'interaction'],
    parameters: dragAndDropSchema,
    execute: async (params: DragAndDropInput) => {
      await session.page.dragAndDrop(params.source, params.target);
      return { dropped: true };
    },
  });
}

function escapeSelectorString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildFieldSelectors(key: string): string[] {
  const k = escapeSelectorString(key);
  return [
    `input[name="${k}"]`,
    `input[placeholder="${k}"]`,
    `input[aria-label="${k}"]`,
    `textarea[name="${k}"]`,
    `select[name="${k}"]`,
  ];
}

/**
 * Where a field may be, the surest place first: its attributes, a control whose whole label is
 * the key, then one with the key as whole words of its label, so "Name" is never "Username"
 */
function fieldLocators(page: Page, key: string): Locator[] {
  const controls = page.locator('input, textarea, select');
  return [
    ...buildFieldSelectors(key).map((selector) => page.locator(selector)),
    controls.and(page.getByLabel(wholeLabel(key))),
    controls.and(page.getByLabel(wholeWords(key))),
  ];
}

export function createFillFormTool(session: BrowserSession) {
  return tool({
    name: 'browser_fill_form',
    description:
      'Smart form filler. Finds inputs by name, placeholder, aria-label, or associated label text and fills them.',
    category: 'web' as const,
    tags: ['browser', 'interaction'],
    parameters: fillFormSchema,
    execute: async (params: FillFormInput) => {
      const page = session.page;
      const filled: string[] = [];
      const errors: Array<{ field: string; error: string }> = [];

      for (const [key, value] of Object.entries(params.fields)) {
        try {
          for (const loc of fieldLocators(page, key)) {
            const count = await loc.count();
            if (count === 0) continue;

            const el = loc.first();

            if (typeof value === 'string') {
              if (usesHumanLikeTyping(session)) {
                await el.fill('');
                await el.pressSequentially(value, { delay: humanTypingDelay() });
              } else {
                await el.fill(value);
              }
            } else if (typeof value === 'boolean') {
              if (value) {
                await el.check();
              } else {
                await el.uncheck();
              }
            } else if (Array.isArray(value)) {
              await el.selectOption(value);
            }

            filled.push(key);
            break;
          }
        } catch (error) {
          errors.push({
            field: key,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return {
        filled,
        skipped: Object.keys(params.fields).filter((k) => !filled.includes(k)),
        errors,
      };
    },
  });
}

/**
 * The real paths of files a page may be given: a page can talk an agent into uploading any file,
 * so only the working directory and `uploadDirs` are open, wherever links lead
 */
async function uploadablePaths(filePaths: string[], uploadDirs: string[] = []): Promise<string[]> {
  const { realpath } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const folders: string[] = [];
  for (const folder of ['.', ...uploadDirs]) {
    const real = await realpath(resolve(folder)).catch(() => null);
    if (real !== null) folders.push(real);
  }

  const uploadable: string[] = [];
  for (const filePath of filePaths) {
    const real = await realpath(resolve(filePath)).catch(() => null);
    if (real === null) throw new Error(`Upload file not found: ${resolve(filePath)}`);
    if (!folders.some((folder) => isWithin(folder, real))) {
      throw new Error(
        `Upload file must be within the working directory or uploadDirs of the session: ${filePath}`
      );
    }
    uploadable.push(real);
  }
  return uploadable;
}

export function createUploadFileTool(session: BrowserSession) {
  return tool({
    name: 'browser_upload_file',
    description:
      'Upload files to a file input element. Takes files of the working directory and of the folders the session allows.',
    category: 'web' as const,
    tags: ['browser', 'interaction'],
    parameters: uploadFileSchema,
    execute: async (params: UploadFileInput) => {
      const filePaths = await uploadablePaths(params.filePaths, session.config.uploadDirs);
      await session.page.setInputFiles(params.selector, filePaths);
      return { uploaded: true };
    },
  });
}

export function createInteractionTools(session: BrowserSession) {
  return toolset(
    createClickTool(session),
    createTypeTool(session),
    createSelectOptionTool(session),
    createHoverTool(session),
    createScrollTool(session),
    createPressKeyTool(session),
    createDragAndDropTool(session),
    createFillFormTool(session),
    createUploadFileTool(session)
  );
}
