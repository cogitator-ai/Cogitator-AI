import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { watchTarget } from '../manager/glob.js';

describe('watchTarget', () => {
  it.each<[string, string, number | undefined, string[], string[]]>([
    [
      './plugins/*.wasm',
      './plugins',
      0,
      ['plugins/a.wasm', './plugins/a.b.wasm'],
      ['plugins/a.wasm.md', 'plugins/x/a.wasm', 'plugins/.a.wasm', 'a.wasm'],
    ],
    ['*.wasm', '.', 0, ['a.wasm'], ['x/a.wasm', 'awasm']],
    ['/opt/*/tool.wasm', '/opt', 1, ['/opt/x/tool.wasm'], ['/opt/tool.wasm', '/opt/x/y/tool.wasm']],
    ['/*.wasm', '/', 0, ['/a.wasm'], ['/x/a.wasm']],
    [
      'plugins/**/*.wasm',
      'plugins',
      undefined,
      ['plugins/a.wasm', 'plugins/x/y/a.wasm'],
      ['plugins/a.md'],
    ],
    ['plugins/**', 'plugins', undefined, ['plugins/x/a'], ['other/a']],
    [
      'p/{calc,json}-?.wasm',
      'p',
      0,
      ['p/calc-1.wasm', 'p/json-2.wasm'],
      ['p/calc.wasm', 'p/xml-1.wasm'],
    ],
    ['p/[a-c][!0-9].wasm', 'p', 0, ['p/bx.wasm'], ['p/dx.wasm', 'p/b1.wasm']],
    ['p/.*.wasm', 'p', 0, ['p/.a.wasm'], ['p/a.wasm']],
    ['p/a+(b)*', 'p', 0, ['p/a+(b)c'], ['p/aab']],
  ])('reads %s', (pattern, path, depth, matching, others) => {
    const target = watchTarget(pattern);
    expect([target.path, target.depth]).toEqual([path, depth]);
    expect(matching.filter((file) => !target.matches(file))).toEqual([]);
    expect(others.filter((file) => target.matches(file))).toEqual([]);
  });

  it('takes a path without wildcards as it is, with everything in it', () => {
    const folder = fileURLToPath(new URL('.', import.meta.url));
    const target = watchTarget(folder);
    expect([target.path, target.depth]).toEqual([folder, undefined]);
    expect(target.matches(`${folder}plugins/a.wasm`)).toBe(true);
  });
});
