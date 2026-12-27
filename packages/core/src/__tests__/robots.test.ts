import { describe, expect, it } from 'vitest';
import { RobotsPolicy, robotsAllowsPath, robotsRulesFor } from '../web/robots';

const ROBOTS = `# example
Disallow: /before-any-group
User-agent: *
Disallow: /private/ # not for bots
Allow: /private/press/
Disallow: /*.pdf$
Crawl-delay: 10
not a line of robots.txt

User-agent: NewsBot
USER-AGENT : OtherBot
disallow: /archive
Allow: /archive/today

User-agent: Blocked
Disallow: /

User-agent: newsbot
Disallow: /drafts
`;

describe('the rules of a robots.txt', () => {
  const allowed = (agent: string, path: string, robots = ROBOTS) =>
    robotsAllowsPath(robotsRulesFor(robots, agent), path);

  it.each([
    ['/news/1', true],
    ['/before-any-group', true],
    ['/private/x', false],
    ['/private/press/release', true],
    ['/report.pdf', false],
    ['/report.pdf?page=2', true],
  ])('of * hold for a bot it does not name: %s %s', (path, expected) => {
    expect(allowed('AnyBot', path)).toBe(expected);
  });

  it.each([
    ['newsbot', '/private/x', true],
    ['newsbot', '/archive/2020', false],
    ['newsbot', '/archive/today', true],
    ['newsbot', '/drafts/1', false],
    ['OtherBot', '/archive', false],
    ['OtherBot', '/drafts/1', true],
    ['Blocked', '/', false],
  ])('of its groups hold for a bot it names: %s %s %s', (agent, path, expected) => {
    expect(allowed(agent, path)).toBe(expected);
  });

  it('are for every agent named before them, a sitemap between the names or not', () => {
    const robots = 'User-agent: a\nSitemap: https://a.test/s.xml\nUser-agent: b\nDisallow: /';
    expect(allowed('a', '/x', robots)).toBe(false);
    expect(allowed('b', '/x', robots)).toBe(false);
  });

  it('read lines that end like on Windows', () => {
    expect(allowed('x', '/a', 'User-agent: *\r\nDisallow: /a\r\n')).toBe(false);
  });

  it('allow everything where nothing is disallowed', () => {
    expect(allowed('x', '/a', 'User-agent: *\nDisallow:\n')).toBe(true);
    expect(allowed('x', '/a', '')).toBe(true);
  });

  it.each([[['+/a', '-/a']], [['-/a', '+/a']], [['-/', '+/a']], [['+/a', '-/']]])(
    'let the longest pattern win, and allow a tie: %j',
    (lines) => {
      const rules = lines.map((line) => ({ allow: line.startsWith('+'), pattern: line.slice(1) }));
      expect(robotsAllowsPath(rules, '/a')).toBe(true);
    }
  );
});

describe('a pattern of a robots.txt', () => {
  const matches = (pattern: string, path: string) =>
    !robotsAllowsPath([{ allow: false, pattern }], path);

  it.each([
    ['/a', '/ab', true],
    ['/a', '/b/a', false],
    ['/a*b', '/axxxb', true],
    ['/a*b', '/axxx', false],
    ['/*.php$', '/index.php', true],
    ['/*.php$', '/index.php?x=1', false],
    ['/a*b*c$', '/abbbc', true],
    ['/a*b*c$', '/acb', false],
    ['/a*b*c', '/acb', false],
    ['/a*b*b', '/ab', false],
    ['/a*a$', '/a', false],
    ['/x.y', '/xzy', false],
    ['/p(1)', '/p(1)/page', true],
    ['/exact$', '/exact', true],
    ['/exact$', '/exactly', false],
    ['*', '/anything', true],
    ['/личное', '/%D0%BB%D0%B8%D1%87%D0%BD%D0%BE%D0%B5/a', true],
    ['/%d0%bb', '/%D0%BB', true],
    ['/%7Eann', '/~ann', true],
    ['/a%2Fb', '/a/b', false],
  ])('%s against %s: %s', (pattern, path, expected) => {
    expect(matches(pattern, path)).toBe(expected);
  });

  it('cannot stall the matcher', () => {
    const started = process.cpuUsage();
    expect(matches(`/${'a*'.repeat(200)}b`, `/${'a'.repeat(50_000)}`)).toBe(false);
    const { user, system } = process.cpuUsage(started);
    expect((user + system) / 1000).toBeLessThan(2000);
  });
});

describe('RobotsPolicy', () => {
  function site(answers: Record<string, (() => Response) | Error>) {
    const requests: [string, HeadersInit | undefined][] = [];
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push([url, init?.headers]);
      const answer = answers[url];
      if (answer instanceof Error) throw answer;
      return answer?.() ?? new Response('', { status: 404 });
    };
    return { fetch, requests };
  }

  it('reads a site once an hour, with its User-Agent, for the first word of it', async () => {
    let now = 0;
    const { fetch, requests } = site({ 'https://a.test/robots.txt': () => new Response(ROBOTS) });
    const userAgent = 'NewsBot/1.0 (+https://bot.test)';
    const policy = new RobotsPolicy({ userAgent, fetch, now: () => now });

    expect(await policy.allows('https://a.test/private/x')).toBe(true);
    expect(await policy.allows('https://a.test/archive/old')).toBe(false);
    now = 60 * 60 * 1000 - 1;
    await policy.allows('https://a.test/');
    expect(requests).toEqual([['https://a.test/robots.txt', { 'user-agent': userAgent }]]);
    now++;
    await policy.allows('https://a.test/');
    expect(requests).toHaveLength(2);
  });

  it('matches the token it is given, and the query of a URL', async () => {
    const { fetch } = site({
      'https://a.test/robots.txt': () => new Response('User-agent: mine\nDisallow: /*?draft'),
    });
    const policy = new RobotsPolicy({ userAgent: 'Other/1.0', token: 'Mine', fetch });
    expect(await policy.allows('https://a.test/a?draft=1')).toBe(false);
    expect(await policy.allows('https://a.test/a')).toBe(true);
  });

  it('reads all of a site without a robots.txt, nothing of one that fails, until it asks again', async () => {
    let now = 0;
    let status = 500;
    const { fetch } = site({
      'https://gone.test/robots.txt': () => new Response('', { status: 404 }),
      'http://down.test/robots.txt': () => new Response('', { status }),
      'https://dead.test/robots.txt': new Error('ECONNRESET'),
    });
    const policy = new RobotsPolicy({ userAgent: 'Bot', fetch, cacheMs: 1000, now: () => now });

    expect(await policy.allows('https://gone.test/a')).toBe(true);
    expect(await policy.allows('http://down.test/a')).toBe(false);
    expect(await policy.allows('https://dead.test/a')).toBe(false);
    status = 200;
    expect(await policy.allows('http://down.test/a')).toBe(false);
    now = 1000;
    expect(await policy.allows('http://down.test/a')).toBe(true);
  });

  it('does not judge schemes other than http and https', async () => {
    const { fetch, requests } = site({});
    const policy = new RobotsPolicy({ userAgent: 'Bot', fetch });
    expect(await policy.allows('file:///etc/hosts')).toBe(true);
    expect(requests).toEqual([]);
  });
});
