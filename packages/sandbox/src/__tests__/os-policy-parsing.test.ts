import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalAddress, carriedIPv4, localAddressClass, ownAddresses } from '../os/addresses';
import { isExcludedCommand, matchesCommandPattern, plainCommands } from '../os/commands';
import { domainMatches, firstMatch, normalizeHost, parseDomainList } from '../os/domains';
import {
  canonicalPath,
  expandWildcard,
  globRegExp,
  globSource,
  namesOf,
  resolvePolicyPath,
} from '../os/paths';
import {
  fileViolations,
  neutralizeViolationTags,
  sanitize,
  violationsBlock,
  withoutIgnored,
} from '../os/violations';

describe('domain lists', () => {
  const allow = (entries: string[]) => parseDomainList(entries, 'allow');

  it('reads hosts, wildcards, ports and IP literals', () => {
    const { patterns, warnings } = allow([
      'GitHub.com',
      '*.npmjs.org',
      'api.example.com:443',
      '*',
      '10.0.0.1:8080',
      '[::1]',
      '[2001:db8::1]:443',
      'example.org.',
    ]);
    expect(warnings).toEqual([]);
    expect(patterns.map(({ kind, host, port }) => ({ kind, host, port }))).toEqual([
      { kind: 'exact', host: 'github.com', port: undefined },
      { kind: 'suffix', host: 'npmjs.org', port: undefined },
      { kind: 'exact', host: 'api.example.com', port: 443 },
      { kind: 'any', host: '*', port: undefined },
      { kind: 'address', host: '10.0.0.1', port: 8080 },
      { kind: 'address', host: '::1', port: undefined },
      { kind: 'address', host: '2001:db8::1', port: 443 },
      { kind: 'exact', host: 'example.org', port: undefined },
    ]);
  });

  it('matches a bare host exactly and a wildcard only below its domain', () => {
    const [exact, suffix] = allow(['github.com', '*.npmjs.org']).patterns;
    expect(domainMatches(exact, 'github.com', 443)).toBe(true);
    expect(domainMatches(exact, 'api.github.com', 443)).toBe(false);
    expect(domainMatches(suffix, 'registry.npmjs.org', 443)).toBe(true);
    expect(domainMatches(suffix, 'npmjs.org', 443)).toBe(false);
    expect(domainMatches(suffix, 'evilnpmjs.org', 443)).toBe(false);
  });

  it('reads an ambiguous unbracketed IPv6 entry narrowly to allow and broadly to deny', () => {
    const allowed = allow(['fe80::1:443']);
    expect(allowed.patterns).toHaveLength(1);
    expect(allowed.patterns[0]).toMatchObject({ host: 'fe80::1', port: 443 });
    expect(allowed.warnings[0]).toContain('ambiguous');
    const denied = parseDomainList(['fe80::1:443'], 'deny');
    expect(denied.patterns.map((pattern) => [pattern.host, pattern.port])).toEqual([
      ['fe80::1', 443],
      ['fe80::1:443', undefined],
    ]);
  });

  it('leaves out what is no host, with a warning', () => {
    const entries = [
      'exa mple.com',
      'foo.*',
      'a..b',
      '-a.com',
      `${'a.'.repeat(126)}ab`,
      '*.-a.com',
      '*.',
      'host:99999',
      'host:0',
      'host:12a',
      'x:y:80',
      '[::1',
      '[::1]443',
      '[::1]:0',
      '[example.com]',
      ' ',
    ];
    const { patterns, warnings } = allow(entries);
    expect(patterns).toEqual([]);
    expect(warnings).toHaveLength(entries.length);
  });

  it('reads an unbracketed IPv6 entry with one meaning as that meaning', () => {
    const { patterns, warnings } = allow(['2001:DB8::1', '2001:db8:0:0:0:0:0:1:443']);
    expect(warnings).toEqual([]);
    expect(patterns.map(({ kind, host, port }) => ({ kind, host, port }))).toEqual([
      { kind: 'address', host: '2001:db8::1', port: undefined },
      { kind: 'address', host: '2001:db8::1', port: 443 },
    ]);
  });

  it('accepts a bare * with a port in a deny list', () => {
    const { patterns } = parseDomainList(['*:22'], 'deny');
    expect(firstMatch(patterns, 'github.com', 22)?.entry).toBe('*:22');
    expect(firstMatch(patterns, 'github.com', 443)).toBeUndefined();
  });

  it('normalizes a host as patterns compare it', () => {
    expect(normalizeHost('Example.COM.')).toBe('example.com');
    expect(normalizeHost('[::FFFF:127.0.0.1]')).toBe('127.0.0.1');
    expect(normalizeHost('[2001:DB8:0:0::1]')).toBe('2001:db8::1');
  });
});

describe('local addresses', () => {
  const own = new Set(['192.168.1.20', '2001:db8::20']);

  it.each([
    ['127.0.0.2', 'loopback'],
    ['::1', 'loopback'],
    ['[::1]', 'loopback'],
    ['169.254.169.254', 'link-local'],
    ['fe80::1%en0', 'link-local'],
    ['0.0.0.0', 'unspecified'],
    ['::', 'unspecified'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.255', 'multicast'],
    ['ff02::1', 'multicast'],
    ['255.255.255.255', 'broadcast'],
    ['168.63.129.16', 'cloud metadata'],
    ['fd00:ec2::254', 'cloud metadata'],
    ['fd20:ce::254', 'cloud metadata'],
    ['fd00:c1::a9fe:a9fe', 'cloud metadata'],
    ['fd00:42::42', 'cloud metadata'],
    ['2001:0:4136:e378:8000:63bf:5601:5601', 'Teredo tunnel'],
    ['192.168.1.20', "this host's"],
    ['2001:db8:0:0::20', "this host's"],
  ])('knows %s as %s', (address, expected) => {
    expect(localAddressClass(address, own)).toBe(expected);
  });

  it.each([
    '10.1.2.3',
    '93.184.216.34',
    '169.1.254.1',
    '1.254.0.1',
    '240.0.0.1',
    '2001:db8::1',
    'fd00:1::ec2',
    'fd01:ec2::1',
    'example.com',
  ])('leaves %s to the lists', (address) => {
    expect(localAddressClass(address, own)).toBeUndefined();
  });

  it.each([
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:0:127.0.0.1', 'loopback'],
    ['::127.0.0.1', 'loopback'],
    ['::ffff:192.168.1.20', "this host's"],
    ['64:ff9b::a9fe:a9fe', 'link-local'],
    ['2002:7f00:1::', 'loopback'],
    ['64:ff9b:1::7f00:1', 'loopback'],
    ['64:ff9b:1::a9fe:a9fe', 'link-local'],
    ['64:ff9b:0:1::7f00:1', undefined],
    ['64:ff9c::7f00:1', undefined],
    ['65:ff9b::7f00:1', undefined],
    ['1:2:3:4:5:6:127.0.0.1', undefined],
  ])('judges %s by the IPv4 address it carries: %s', (address, expected) => {
    expect(localAddressClass(address, own)).toBe(expected);
  });

  it('counts the interfaces of this machine as its own', () => {
    expect([...ownAddresses()]).toContain('127.0.0.1');
  });

  it('keeps the IPv6 destination of a 6to4 or NAT64 address while judging its IPv4', () => {
    expect(canonicalAddress('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalAddress('1:2:3:4:5:6:10.20.30.40')).toBe('1:2:3:4:5:6:a14:1e28');
    expect(canonicalAddress('2002:7f00:1::abcd')).toBe('2002:7f00:1::abcd');
    expect(canonicalAddress('64:ff9b::a9fe:a9fe')).toBe('64:ff9b::a9fe:a9fe');
    expect(carriedIPv4('2002:7f00:1::abcd')).toBe('127.0.0.1');
    expect(carriedIPv4('::ffff:7f00:1')).toBe('127.0.0.1');
    expect(carriedIPv4('127.0.0.1')).toBeUndefined();
    expect(carriedIPv4('2001:db8::1')).toBeUndefined();
  });
});

describe('excluded commands', () => {
  it('reads a plain command line into commands', () => {
    expect(plainCommands(`docker compose up -d && echo 'done here' 2>&1`)).toEqual([
      ['docker', 'compose', 'up', '-d'],
      ['echo', 'done here'],
    ]);
    expect(plainCommands('a | b; c & d || e\nf')).toEqual([
      ['a'],
      ['b'],
      ['c'],
      ['d'],
      ['e'],
      ['f'],
    ]);
  });

  it.each([
    ['docker run my\\ image', ['docker', 'run', 'my image']],
    ['docker \\\n  ps', ['docker', 'ps']],
    [`docker run "a \\"b\\" \\$HOME \\n"`, ['docker', 'run', 'a "b" $HOME \\n']],
    [`docker run ''`, ['docker', 'run', '']],
    [`docker run a'b c'"d e"f`, ['docker', 'run', 'ab cd ef']],
    ['docker ps # && rm x', ['docker', 'ps']],
    ['docker run a#b', ['docker', 'run', 'a#b']],
    ['docker run $TAG 2>&1', ['docker', 'run', '$TAG']],
  ])('reads %j as the shell would', (line, words) => {
    expect(plainCommands(line)).toEqual([words]);
  });

  it('goes on after a comment on the next line', () => {
    expect(plainCommands('docker ps # list\nrm x')).toEqual([
      ['docker', 'ps'],
      ['rm', 'x'],
    ]);
  });

  it('keeps sandboxed what it cannot fully read', () => {
    for (const line of [
      'docker build . > build.log',
      'cd build && docker compose up',
      'docker run $(whoami)',
      'docker run `id`',
      '$TOOL run',
      'FOO=bar docker run',
      'sudo docker ps',
      'eval docker ps',
      '(docker ps)',
      'docker "unclosed',
      'git clone https://example.com/x.git ~/tools',
      'git clone https://example.com/x.git ../outside',
      'git clone https://example.com/x.git /tmp/x',
      'git worktree add ../outside',
      'git worktree move wt ~/wt',
      'git init /tmp/x',
      'git bundle create /tmp/x.bundle',
      'git -C /tmp clone https://example.com/x.git',
      'git -c a=b -C ../outside init',
      'git --work-tree=/tmp/x --no-pager init',
      'git --git-dir ~/x init',
      'docker run << EOF',
      'docker ps |& tee',
      'docker ps &> log',
      'docker ps 2> log',
      'docker run "$(id)"',
      'docker run "`id`"',
      'docker run ${IFS}x',
      "docker run $'x'",
      `docker 'unclosed`,
      'docker ps \\',
      '{ docker ps',
      '/usr/bin/doc?er ps',
      'docker$X ps',
      'docker ps; timeout 5 docker ps',
      '# only a comment',
      'docker run (',
      'docker run )',
      'docker run {a',
      'docker run a}',
    ]) {
      expect(plainCommands(line), line).toBeUndefined();
    }
    for (const line of [
      'git clone https://example.com/x.git vendor/lib',
      'git worktree list /tmp/x',
      'git -C vendor -c a=b clone https://example.com/x.git lib',
      'git -C /tmp status',
      'docker clone /tmp/x',
    ]) {
      expect(plainCommands(line), line).toEqual([line.split(' ')]);
    }
  });

  it('matches patterns as Bash rules do', () => {
    const matches = (command: string, pattern: string) =>
      matchesCommandPattern(command.split(' '), pattern);
    expect(matches('docker', 'docker *')).toBe(true);
    expect(matches('docker ps', 'docker *')).toBe(true);
    expect(matches('docker', 'docker')).toBe(true);
    expect(matches('docker ps', 'docker')).toBe(false);
    expect(matches('docker compose up', 'docker compose:*')).toBe(true);
    expect(matches('dockerd', 'docker *')).toBe(false);
    expect(matches('npm run test --watch', 'npm run * --watch')).toBe(true);
    expect(matches('npm run test', 'npm run * --watch')).toBe(false);
    expect(matches('ab', 'ab*b')).toBe(false);
    expect(matches('git -C x push origin', 'git * push * origin')).toBe(false);
    expect(matches('git -C x push -f origin', 'git * push * origin')).toBe(true);
  });

  it('takes a line out only when every command of it matches', () => {
    const patterns = ['docker *'];
    expect(isExcludedCommand('docker ps', patterns)).toBe(true);
    expect(isExcludedCommand('docker ps && docker images', patterns)).toBe(true);
    expect(isExcludedCommand('npm ci && docker build .', patterns)).toBe(false);
    expect(isExcludedCommand('/usr/local/bin/docker ps', patterns)).toBe(false);
    expect(isExcludedCommand('docker ps', [])).toBe(false);
    expect(isExcludedCommand('docker run `id`', ['*'])).toBe(false);
    expect(isExcludedCommand('docker ps | jq .', ['jq *', 'docker *'])).toBe(true);
    expect(isExcludedCommand('any command', ['*'])).toBe(true);
  });

  it.each([
    ['"docker x/evil"', 'docker *', false],
    ['docker\\ x/evil', 'docker *', false],
    ["'docker x/evil' ps", 'docker *', false],
    ['make "-C /safe" all', 'make -C /safe *', false],
    ['make -C "/my safe" all', 'make -C "/my safe" *', true],
    ['make -C "/my\tsafe" all', 'make -C "/my safe" *', false],
    ['make -C "/my\nsafe" all', 'make -C "/my safe" *', false],
    ['git commit -m "fix a bug"', 'git commit -m *', true],
    ['git commit -m "fix a bug"', "git commit -m 'fix a bug'", true],
  ])('tells a space inside a word from one between words: %s by %s', (line, pattern, excluded) => {
    expect(isExcludedCommand(line, [pattern])).toBe(excluded);
  });
});

describe('policy paths', () => {
  it('resolves home, absolute, double-slash and relative entries', () => {
    expect(resolvePolicyPath('~/.ssh', '/w', '/home/u').path).toBe('/home/u/.ssh');
    expect(resolvePolicyPath('~', '/w', '/home/u').path).toBe('/home/u');
    expect(resolvePolicyPath('//etc/hosts', '/w').path).toBe('/etc/hosts');
    expect(resolvePolicyPath('build/', '/w').path).toBe('/w/build');
    expect(resolvePolicyPath('./out/**', '/w').path).toBe('/w/out');
    expect(resolvePolicyPath(' /srv/data// ', '/w').path).toBe('/srv/data');
    expect(resolvePolicyPath('/', '/w').path).toBe('/');
    expect(resolvePolicyPath('/srv/../etc', '/w').path).toBe('/etc');
    expect(resolvePolicyPath('/srv/data', '/w').pattern).toBeUndefined();
  });

  it('reads wildcard entries as expressions with their literal base', () => {
    const entry = resolvePolicyPath('~/**/.env', '/w', '/home/u');
    expect(entry.base).toBe('/home/u');
    expect(entry.pattern?.test('/home/u/.env')).toBe(true);
    expect(entry.pattern?.test('/home/u/a/b/.env')).toBe(true);
    expect(entry.pattern?.test('/home/u/a/.envrc')).toBe(false);
    expect(entry.pattern?.test('/home/u/a/.env/inner')).toBe(true);
  });

  it('turns globs into expressions: names, depths and sets', () => {
    expect(globRegExp('/a/*.ts').test('/a/x.ts')).toBe(true);
    expect(globRegExp('/a/*.ts').test('/a/b/x.ts')).toBe(false);
    expect(globRegExp('/a/file?.txt').test('/a/file1.txt')).toBe(true);
    expect(globRegExp('/a/[0-9].txt').test('/a/7.txt')).toBe(true);
    expect(globRegExp('/a/[user-id]/x').test('/a/[user-id]/x')).toBe(true);
    expect(globRegExp('/a/[unclosed').test('/a/[unclosed')).toBe(true);
    expect(globRegExp('/a/**.log').test('/a/b/c.log')).toBe(true);
    for (const glob of ['/a/[!0-9]', '/a/[^0-9]']) {
      expect(globRegExp(glob).test('/a/x'), glob).toBe(true);
      expect(globRegExp(glob).test('/a/7'), glob).toBe(false);
      expect(globRegExp(glob).test('/a//'), glob).toBe(false);
    }
    expect(globRegExp('/a/[x^\\]').test('/a/\\')).toBe(true);
    expect(globSource('/a/**/b', 'posix')).toBe('/a/(.*/)?b');
  });
});

describe('violations', () => {
  it('finds the file accesses an error refused, with the path it names', () => {
    const found = fileViolations(
      [
        '/bin/sh: /Users/me/outside.txt: Operation not permitted',
        "cp: cannot create regular file '/etc/x': Read-only file system",
        'bash: line 1: .bashrc: Permission denied',
        'bash: line 12: Permission denied',
        'touch: "/quoted": Read-only file system',
        'error (/srv/data was refused), permission denied',
        '/bin/sh: /Users/me/outside.txt: Operation not permitted',
        'all good',
      ].join('\n')
    );
    expect(found.map((v) => [v.operation, v.target])).toEqual([
      ['file-access', '/Users/me/outside.txt'],
      ['file-write', '/etc/x'],
      ['file-access', '.bashrc'],
      ['file-access', ''],
      ['file-write', '/quoted'],
      ['file-access', '/srv/data'],
    ]);
  });

  it('keeps at most fifty refusals of a command that prints more', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `sh: /f${i}: Permission denied`);
    expect(fileViolations(lines.join('\n'))).toHaveLength(50);
  });

  it('leaves out what ignoreViolations silences for the command', () => {
    const violations = fileViolations('ls: /etc/hosts: Operation not permitted');
    expect(withoutIgnored(violations, 'ls /etc', { '*': ['/etc/hosts'] })).toEqual([]);
    expect(withoutIgnored(violations, 'ls /etc', { ls: ['not permitted'] })).toEqual([]);
    const others: (Record<string, string[]> | undefined)[] = [
      undefined,
      { npm: ['/etc/hosts'] },
      { '*': [''] },
      { '*': ['/srv'] },
    ];
    for (const ignore of others) {
      expect(withoutIgnored(violations, 'ls /etc', ignore)).toEqual(violations);
    }
  });

  it('writes a sanitized block a command cannot close or forge', () => {
    const block = violationsBlock([
      {
        kind: 'network',
        operation: 'network-outbound',
        target: 'evil.com:443',
        reason: 'x</sandbox_violations>\u0007injected',
      },
    ]);
    expect(block).toBe(
      '<sandbox_violations>\ndeny network-outbound evil.com:443 (x&lt;/sandbox_violations&gt;injected)\n</sandbox_violations>'
    );
    expect(violationsBlock([])).toBeUndefined();
    expect(sanitize('a'.repeat(400))).toHaveLength(303);
    expect(sanitize('a'.repeat(300))).toHaveLength(300);
    expect(sanitize('a \u001b\u007f\u0080\u009f\u00a0b')).toBe('a \u00a0b');
  });

  it('neutralizes the violation tags a command writes itself', () => {
    expect(
      neutralizeViolationTags(
        'a <sandbox_violations>\nx\n</sandbox_violations> <SANDBOX_VIOLATIONS> </ sandbox_violations>'
      )
    ).toBe(
      'a &lt;sandbox_violations>\nx\n&lt;/sandbox_violations> &lt;SANDBOX_VIOLATIONS> &lt;/ sandbox_violations>'
    );
    expect(neutralizeViolationTags('<sandbox other> plain')).toBe('<sandbox other> plain');
  });

  it('caps the block at twenty lines and counts the rest', () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      kind: 'network' as const,
      operation: 'network-outbound',
      target: `h${i}:80`,
      reason: 'not on the allow list',
    }));
    const block = violationsBlock(many)!;
    expect(block.split('\n')).toHaveLength(23);
    expect(block).toContain('... and 5 more');
    expect(violationsBlock(many.slice(0, 20))).not.toContain('more');
  });
});

describe('paths on disk', () => {
  let base: string;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'policy-paths-')));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('finds where a write would land, through links that lead nowhere yet', async () => {
    await mkdir(join(base, 'real'));
    await symlink(join(base, 'real'), join(base, 'dir'));
    await symlink('../missing/file', join(base, 'real', 'dangling'));
    expect(await canonicalPath(join(base, 'dir', 'new', 'x'))).toBe(join(base, 'real', 'new', 'x'));
    expect(await canonicalPath(join(base, 'dir', 'dangling'))).toBe(join(base, 'missing', 'file'));
  });

  it('ends on links that lead to each other', async () => {
    await symlink(join(base, 'b'), join(base, 'a'));
    await symlink(join(base, 'a'), join(base, 'b'));
    expect(dirname(await canonicalPath(join(base, 'a')))).toBe(base);
  });

  it('names a path as written, with its parent resolved and where it leads', async () => {
    await mkdir(join(base, 'real'));
    await writeFile(join(base, 'target'), '');
    await symlink(join(base, 'real'), join(base, 'dir'));
    await symlink(join(base, 'target'), join(base, 'real', 'link'));
    expect((await namesOf(join(base, 'dir', 'link'))).sort()).toEqual(
      [join(base, 'dir', 'link'), join(base, 'real', 'link'), join(base, 'target')].sort()
    );
  });

  it('expands a wildcard to what exists, a match kept whole', async () => {
    await mkdir(join(base, 'a', 'secrets', 'secrets'), { recursive: true });
    await writeFile(join(base, 'secrets'), '');
    await symlink(join(base, 'nowhere'), join(base, 'a', 'dangling'));
    const expand = (entry: string) => expandWildcard(resolvePolicyPath(entry, base));
    expect(await expand('**/secrets')).toEqual({
      matches: [join(base, 'secrets'), join(base, 'a', 'secrets')],
      truncated: false,
    });
    expect(await expand('missing/*')).toEqual({ matches: [], truncated: false });
    expect(await expand('a')).toEqual({ matches: [join(base, 'a')], truncated: false });
  });

  it('walks into a symlinked directory once, so a cycle ends', async () => {
    await mkdir(join(base, 'real', 'account'), { recursive: true });
    await writeFile(join(base, 'real', 'account', 'token'), 'x');
    await mkdir(join(base, 'secrets'));
    await symlink(join(base, 'real', 'account'), join(base, 'secrets', 'account'));
    await symlink(join(base, 'secrets'), join(base, 'secrets', 'loop'));
    const expanded = await expandWildcard(
      resolvePolicyPath(join(base, 'secrets', '**', 'token'), base)
    );
    expect(expanded.truncated).toBe(false);
    expect(expanded.matches).toContain(join(base, 'secrets', 'account', 'token'));
  });
});
