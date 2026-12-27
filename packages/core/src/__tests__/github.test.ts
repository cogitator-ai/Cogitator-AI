import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { githubApi } from '../tools/github';
import { stalledResponse } from './helpers/stalled-response';
import { createToolContext } from './helpers/tool-context';

type Args = Parameters<typeof githubApi.execute>[0];

let requests: { call: string; headers: unknown; body?: unknown }[];

function answer(respond: (init: RequestInit) => Response) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    requests.push({
      call: `${init.method ?? 'GET'} ${new URL(url).href.replace('https://api.github.com', '')}`,
      headers: init.headers,
      ...(init.body !== undefined && { body: JSON.parse(String(init.body)) }),
    });
    return respond(init);
  });
}

const run = (args: Partial<Args> & Pick<Args, 'action'>, signal?: AbortSignal) =>
  githubApi.execute(
    { owner: 'acme', repo: 'app', ...args },
    createToolContext(signal && { signal })
  );

const issue = {
  number: 42,
  title: 'Login fails',
  state: 'open',
  html_url: 'https://github.com/acme/app/issues/42',
  body: 'On Safari',
  user: { login: 'ann' },
  labels: [{ name: 'bug' }, { name: 'p1' }],
  assignees: [{ login: 'bo' }],
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
};
const pull = {
  ...issue,
  html_url: 'https://github.com/acme/app/pull/42',
  head: { ref: 'fix' },
  base: { ref: 'main' },
  merged: false,
  mergeable: true,
};

beforeEach(() => {
  vi.stubEnv('GITHUB_TOKEN', 'token');
  requests = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('github_api reads', () => {
  it('a repository, with the token in a header', async () => {
    answer(() =>
      Response.json({
        id: 1,
        name: 'app',
        full_name: 'acme/app',
        description: 'An app',
        html_url: 'https://github.com/acme/app',
        default_branch: 'main',
        stargazers_count: 10,
        forks_count: 5,
        open_issues_count: 2,
        language: 'TypeScript',
        topics: ['ai'],
      })
    );

    expect(await run({ action: 'get_repo' })).toEqual({
      name: 'app',
      fullName: 'acme/app',
      description: 'An app',
      url: 'https://github.com/acme/app',
      defaultBranch: 'main',
      stars: 10,
      forks: 5,
      openIssues: 2,
      language: 'TypeScript',
      topics: ['ai'],
    });
    expect(requests).toEqual([
      {
        call: 'GET /repos/acme/app',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: 'Bearer token',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    ]);
  });

  it('issues without the pull requests GitHub lists among them', async () => {
    answer(() => Response.json([issue, { ...pull, pull_request: {} }]));

    expect(await run({ action: 'list_issues', state: 'closed', perPage: 50, page: 2 })).toEqual([
      {
        number: 42,
        title: 'Login fails',
        state: 'open',
        url: 'https://github.com/acme/app/issues/42',
        author: 'ann',
        labels: ['bug', 'p1'],
        createdAt: '2026-01-01T00:00:00Z',
      },
    ]);
    expect(requests[0]?.call).toBe('GET /repos/acme/app/issues?state=closed&per_page=50&page=2');
  });

  it('one issue whole', async () => {
    answer(() => Response.json(issue));
    expect(await run({ action: 'get_issue', number: 42 })).toEqual({
      number: 42,
      title: 'Login fails',
      state: 'open',
      url: 'https://github.com/acme/app/issues/42',
      body: 'On Safari',
      author: 'ann',
      labels: ['bug', 'p1'],
      assignees: ['bo'],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
    });
    expect(requests[0]?.call).toBe('GET /repos/acme/app/issues/42');
  });

  it('pull requests, a page of 30 unless told otherwise', async () => {
    answer(() => Response.json([pull]));
    expect(await run({ action: 'list_prs' })).toEqual([
      {
        number: 42,
        title: 'Login fails',
        state: 'open',
        url: 'https://github.com/acme/app/pull/42',
        author: 'ann',
        head: 'fix',
        base: 'main',
        createdAt: '2026-01-01T00:00:00Z',
      },
    ]);
    expect(requests[0]?.call).toBe('GET /repos/acme/app/pulls?per_page=30&page=1');
  });

  it('one pull request with its branches and whether it merges', async () => {
    answer(() => Response.json(pull));
    expect(await run({ action: 'get_pr', number: 42 })).toMatchObject({
      number: 42,
      body: 'On Safari',
      head: 'fix',
      base: 'main',
      merged: false,
      mergeable: true,
      labels: ['bug', 'p1'],
    });
    expect(requests[0]?.call).toBe('GET /repos/acme/app/pulls/42');
  });

  it('a file, decoded from base64 as UTF-8', async () => {
    const file = {
      name: 'README.md',
      path: 'docs/README.md',
      sha: 'abc',
      size: 9,
      html_url: 'https://github.com/acme/app/blob/main/docs/README.md',
    };
    const content = Buffer.from('# Привет').toString('base64');
    answer(() => Response.json({ ...file, content, encoding: 'base64' }));
    expect(await run({ action: 'get_file', path: 'docs/README.md' })).toEqual({
      name: 'README.md',
      path: 'docs/README.md',
      sha: 'abc',
      size: 9,
      url: 'https://github.com/acme/app/blob/main/docs/README.md',
      content: '# Привет',
    });

    answer(() => Response.json({ ...file, content: 'as it is', encoding: 'utf-8' }));
    expect(await run({ action: 'get_file', path: 'docs/README.md' })).toMatchObject({
      content: 'as it is',
    });
  });

  it('a directory as a list, and no empty text for a file too large to have one', async () => {
    const entry = { name: 'a.ts', path: 'src/a.ts', type: 'file', size: 3 };
    answer(() => Response.json([{ ...entry, sha: 'abc' }]));
    expect(await run({ action: 'get_file', path: 'src' })).toEqual({
      path: 'src',
      directory: true,
      entries: [entry],
    });

    answer(() => Response.json({ ...entry, size: 2_000_000, content: '', encoding: 'none' }));
    expect(await run({ action: 'get_file', path: 'src/a.ts' })).toMatchObject({
      error: expect.stringContaining('2000000 bytes'),
    });
    answer(() => Response.json({ ...entry, size: 0, content: '', encoding: 'base64' }));
    expect(await run({ action: 'get_file', path: 'src/a.ts' })).toMatchObject({ content: '' });
  });

  it('commits of a ref by their first line', async () => {
    answer(() =>
      Response.json([
        {
          sha: 'abc123def456',
          commit: {
            message: 'fix: login\n\nLong story',
            author: { name: 'Ann', date: '2026-01-01T00:00:00Z' },
          },
          html_url: 'https://github.com/acme/app/commit/abc123def456',
        },
      ])
    );
    expect(await run({ action: 'list_commits', ref: 'release/1.0' })).toEqual([
      {
        sha: 'abc123d',
        fullSha: 'abc123def456',
        message: 'fix: login',
        author: 'Ann',
        date: '2026-01-01T00:00:00Z',
        url: 'https://github.com/acme/app/commit/abc123def456',
      },
    ]);
    expect(requests[0]?.call).toBe(
      'GET /repos/acme/app/commits?per_page=30&page=1&sha=release%2F1.0'
    );

    await run({ action: 'list_commits' });
    expect(requests[1]?.call).toBe('GET /repos/acme/app/commits?per_page=30&page=1');
  });

  it('what a search finds in the repository', async () => {
    answer(() =>
      Response.json({
        total_count: 1,
        items: [{ path: 'src/a.ts', number: 7, title: 'A & B', html_url: 'https://github.com/x' }],
      })
    );
    expect(await run({ action: 'search_code', query: 'a&b', perPage: 5, page: 3 })).toEqual({
      totalCount: 1,
      results: [{ path: 'src/a.ts', url: 'https://github.com/x' }],
    });
    expect(await run({ action: 'search_issues', query: 'is:open #7' })).toEqual({
      totalCount: 1,
      results: [{ number: 7, title: 'A & B', url: 'https://github.com/x' }],
    });
    expect(requests.map((request) => request.call)).toEqual([
      'GET /search/code?q=a%26b%20repo%3Aacme%2Fapp&per_page=5&page=3',
      'GET /search/issues?q=is%3Aopen%20%237%20repo%3Aacme%2Fapp&per_page=30&page=1',
    ]);
  });
});

describe('github_api writes', () => {
  const json = { headers: expect.objectContaining({ 'Content-Type': 'application/json' }) };

  it('a new issue with only what was given', async () => {
    answer(() => Response.json(issue));
    const full = { title: 'Login fails', body: 'On Safari', labels: ['bug'], assignees: ['bo'] };

    expect(await run({ action: 'create_issue', ...full })).toEqual({
      number: 42,
      title: 'Login fails',
      url: 'https://github.com/acme/app/issues/42',
      created: true,
    });
    await run({ action: 'create_issue', title: 'Short' });
    expect(requests).toEqual([
      { call: 'POST /repos/acme/app/issues', body: full, ...json },
      { call: 'POST /repos/acme/app/issues', body: { title: 'Short' }, ...json },
    ]);
  });

  it('changes of an issue, leaving alone what was not given', async () => {
    answer(() => Response.json({ ...issue, state: 'closed' }));

    expect(await run({ action: 'update_issue', number: 42, state: 'closed' })).toEqual({
      number: 42,
      title: 'Login fails',
      state: 'closed',
      url: 'https://github.com/acme/app/issues/42',
      updated: true,
    });
    const full = { title: 'New', labels: [], assignees: ['cy'] };
    await run({ action: 'update_issue', number: 42, body: '', state: 'all', ...full });
    expect(requests).toEqual([
      { call: 'PATCH /repos/acme/app/issues/42', body: { state: 'closed' }, ...json },
      { call: 'PATCH /repos/acme/app/issues/42', body: { ...full, body: '' }, ...json },
    ]);
  });

  it('a new pull request', async () => {
    answer(() => Response.json(pull));
    const body = { title: 'Fix', body: 'Fixes #42', head: 'fix', base: 'main' };
    expect(await run({ action: 'create_pr', ...body })).toEqual({
      number: 42,
      title: 'Login fails',
      url: 'https://github.com/acme/app/pull/42',
      created: true,
    });
    expect(requests).toEqual([{ call: 'POST /repos/acme/app/pulls', body, ...json }]);
  });
});

describe('github_api arguments', () => {
  it.each<[string, Partial<Args> & Pick<Args, 'action'>]>([
    ['Issue number required', { action: 'get_issue' }],
    ['Issue title required', { action: 'create_issue', body: 'x' }],
    ['Issue number required', { action: 'update_issue', title: 'x' }],
    ['PR number required', { action: 'get_pr' }],
    ['PR title required', { action: 'create_pr', head: 'a', base: 'b' }],
    ['Head branch required', { action: 'create_pr', title: 'x', base: 'b' }],
    ['Base branch required', { action: 'create_pr', title: 'x', head: 'a' }],
    ['File path required', { action: 'get_file' }],
    ['Search query required', { action: 'search_code' }],
    ['Search query required', { action: 'search_issues' }],
  ])('without them the model reads "%s" for %j', async (error, args) => {
    answer(() => Response.json({}));
    expect(await run(args)).toEqual({ error, action: args.action });
    expect(requests).toEqual([]);
  });

  it('stay inside the place of the URL they are for', async () => {
    answer(() => Response.json({}));
    await run({ action: 'get_repo', owner: 'a/../b', repo: 'c?d#é e' });
    await run({ action: 'get_file', path: 'src/what?/#1 é.ts', ref: 'v1&path=x#y' });
    await run({ action: 'get_file', path: '%2e%2e/%2e%2e/other' });
    expect(requests.map((request) => request.call)).toEqual([
      'GET /repos/a%2F..%2Fb/c%3Fd%23%C3%A9%20e',
      'GET /repos/acme/app/contents/src/what%3F/%231%20%C3%A9.ts?ref=v1%26path%3Dx%23y',
      'GET /repos/acme/app/contents/%252e%252e/%252e%252e/other',
    ]);
  });
});

describe('github_api and a path that climbs', () => {
  it.each<Partial<Args> & Pick<Args, 'action'>>([
    { action: 'get_file', path: '../../secret/contents/.env' },
    { action: 'get_file', path: 'src/./a.ts' },
    { action: 'create_issue', owner: 'gists', repo: '..', title: 't' },
    { action: 'get_repo', owner: '..' },
  ])('sends nothing for %j', async (args) => {
    answer(() => Response.json({}));
    expect(await run(args)).toMatchObject({ error: expect.stringContaining('not allowed') });
    expect(requests).toEqual([]);
  });
});

describe('github_api failures', () => {
  it('asks for a token before any request', async () => {
    vi.stubEnv('GITHUB_TOKEN', '');
    answer(() => Response.json({}));
    expect(await run({ action: 'get_repo' })).toEqual({
      error: 'GITHUB_TOKEN environment variable not set',
    });
    expect(requests).toEqual([]);
  });

  it('hands the refusal of GitHub and a network failure to the model', async () => {
    answer(() => new Response('{"message":"Not Found"}', { status: 404 }));
    expect(await run({ action: 'get_repo' })).toEqual({
      error: 'GitHub API error 404: {"message":"Not Found"}',
      action: 'get_repo',
    });

    answer(() => {
      throw new TypeError('fetch failed');
    });
    expect(await run({ action: 'get_repo' })).toEqual({
      error: 'fetch failed',
      action: 'get_repo',
    });
  });

  it('answers with an error when a proxy sends a page instead of JSON', async () => {
    answer(() => new Response('<html>Sign in</html>'));
    expect(await run({ action: 'get_repo' })).toMatchObject({
      error: expect.stringContaining('JSON'),
    });
  });

  it('stops with the run', async () => {
    const controller = new AbortController();
    answer((init) => {
      controller.abort();
      init.signal?.throwIfAborted();
      return Response.json({});
    });
    expect(await run({ action: 'get_repo' }, controller.signal)).toEqual({
      error: 'GitHub API request aborted',
      action: 'get_repo',
    });
  });

  it('stops with the run while the body is still coming', async () => {
    const controller = new AbortController();
    answer((init) => stalledResponse(init, () => controller.abort()));
    expect(await run({ action: 'get_repo' }, controller.signal)).toMatchObject({
      error: 'GitHub API request aborted',
    });
  });

  it('gives up on a silent server after 30 seconds', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        'fetch',
        (_url: string, { signal }: RequestInit) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason as Error));
          })
      );
      const result = run({ action: 'get_repo' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await result).toMatchObject({
        error: 'GitHub API request timed out after 30000ms',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
