import { describe, expect, it } from 'vitest';
import type { BrowserToolModule } from '@cogitator-ai/types';
import type { BrowserSession } from '../session';
import { browserTools } from '../tools/index';

const NAMES = {
  navigation: [
    'browser_navigate',
    'browser_go_back',
    'browser_go_forward',
    'browser_reload',
    'browser_wait_for_navigation',
    'browser_get_current_url',
    'browser_wait_for_selector',
  ],
  interaction: [
    'browser_click',
    'browser_type',
    'browser_select_option',
    'browser_hover',
    'browser_scroll',
    'browser_press_key',
    'browser_drag_and_drop',
    'browser_fill_form',
    'browser_upload_file',
  ],
  extraction: [
    'browser_get_text',
    'browser_get_html',
    'browser_get_attribute',
    'browser_get_links',
    'browser_query_selector_all',
    'browser_extract_table',
    'browser_extract_structured',
  ],
  vision: [
    'browser_screenshot',
    'browser_screenshot_element',
    'browser_find_by_description',
    'browser_click_by_description',
  ],
  network: [
    'browser_intercept_request',
    'browser_wait_for_response',
    'browser_block_resources',
    'browser_capture_har',
    'browser_get_api_calls',
    'browser_remove_interceptor',
  ],
};
const MODULES = Object.keys(NAMES) as BrowserToolModule[];

function createSession() {
  const log: string[] = [];
  const session = {
    ensureStarted: async () => void log.push('started'),
    onStart: () => () => undefined,
    get page() {
      log.push('page');
      return { url: () => 'https://site.test/', title: async () => 'Site' };
    },
  };
  return { session: session as unknown as BrowserSession, log };
}

const context = { agentId: 'a', runId: 'r', signal: new AbortController().signal };

describe('browserTools', () => {
  it('gives the tools of every module by default, in a stable order', () => {
    const { session } = createSession();
    const names = browserTools(session).map((tool) => tool.name);
    expect(names).toEqual(MODULES.flatMap((module) => NAMES[module]));
    expect(browserTools(session, { modules: [] })).toEqual([]);
  });

  it.each(MODULES)('gives only the tools of the module %s when asked', (module) => {
    const tools = browserTools(createSession().session, { modules: [module] });
    expect(tools.map((tool) => tool.name)).toEqual(NAMES[module]);
  });

  it('names the modules there are for one it does not know', () => {
    const modules = ['vison'] as unknown as BrowserToolModule[];
    expect(() => browserTools(createSession().session, { modules })).toThrow(
      'Unknown browser tools module "vison". Available modules: navigation, interaction, extraction, vision, network'
    );
  });

  it('describes every tool to a model by an object schema', () => {
    for (const tool of browserTools(createSession().session)) {
      expect(tool.toJSON()).toMatchObject({
        name: tool.name,
        description: expect.stringMatching(/\w+/),
        parameters: { type: 'object' },
      });
    }
  });

  it('starts the browser before a tool uses it', async () => {
    const { session, log } = createSession();
    const tools = browserTools(session, { modules: ['navigation'] });
    const currentUrl = tools.find((tool) => tool.name === 'browser_get_current_url')!;
    expect(log).toEqual([]);
    expect(await currentUrl.execute({}, context)).toEqual({
      url: 'https://site.test/',
      title: 'Site',
    });
    expect(log).toEqual(['started', 'page']);
  });
});
