import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PermissionLayerSettings, SandboxSettingsFile } from '@cogitator-ai/types';
import {
  loadSandboxPolicy,
  readPermissionLayer,
  readSandboxSection,
  sandboxPolicyOf,
  sandboxSettingsPath,
} from '../permissions/index';
import { untrustedSandbox } from '../permissions/sandbox-settings';

const HOME = '/home/dev';
const PROJECT = '/work/project';

function layer(
  name: PermissionLayerSettings['layer'],
  sandbox: SandboxSettingsFile,
  extra: Omit<PermissionLayerSettings, 'layer' | 'sandbox'> = {}
): PermissionLayerSettings {
  const anchor = name === 'project' || name === 'local' ? PROJECT : `/${name}-dir`;
  return { layer: name, origin: `${name}.json`, anchor, sandbox, ...extra };
}

const policyOf = (layers: PermissionLayerSettings[]) =>
  sandboxPolicyOf(layers, { home: HOME, cwd: PROJECT });

describe('readSandboxSection', () => {
  it('reads the keys Cogitator supports and warns about the others', () => {
    const warnings: string[] = [];
    const section = readSandboxSection(
      {
        enabled: true,
        autoAllowBashIfSandboxed: false,
        excludedCommands: ['docker *', 3],
        enableWeakerNestedSandbox: true,
        unknownKey: 1,
        filesystem: { allowWrite: ['~/.kube'], disabled: 'yes' },
        network: { allowedDomains: ['github.com'], httpProxyPort: 8080 },
        credentials: {
          envVars: [
            { name: 'NPM_TOKEN', mode: 'deny' },
            { name: 'GH', mode: 'mask' },
          ],
        },
        bwrapPath: 'relative/bwrap',
      },
      'f.json',
      warnings
    );
    expect(section).toEqual({
      enabled: true,
      autoAllowBashIfSandboxed: false,
      excludedCommands: ['docker *'],
      filesystem: { allowWrite: ['~/.kube'] },
      network: { allowedDomains: ['github.com'] },
      credentials: {
        envVars: [
          { name: 'NPM_TOKEN', mode: 'deny' },
          { name: 'GH', mode: 'mask' },
        ],
      },
    });
    expect(warnings.join('\n')).toMatch(/enableWeakerNestedSandbox is not supported/);
    expect(warnings.join('\n')).toMatch(/unknownKey is not a sandbox setting/);
    expect(warnings.join('\n')).toMatch(/httpProxyPort is not supported/);
    expect(warnings.join('\n')).toMatch(/GH has mode mask/);
    expect(warnings.join('\n')).toMatch(/filesystem.disabled is not a boolean/);
    expect(warnings.join('\n')).toMatch(/bwrapPath is not an absolute path/);
  });

  it('reads every setting it supports', () => {
    const section = {
      failIfUnavailable: false,
      allowUnsandboxedCommands: false,
      ignoreViolations: { 'npm *': ['/tmp'] },
      bwrapPath: '/opt/bwrap',
      socatPath: '/opt/socat',
      filesystem: {
        denyWrite: ['a'],
        denyRead: ['b'],
        allowRead: ['c'],
        allowManagedReadPathsOnly: false,
        disabled: true,
      },
      network: {
        deniedDomains: ['a.com'],
        allowUnixSockets: ['/s'],
        strictAllowlist: true,
        allowManagedDomainsOnly: false,
        allowLocalBinding: true,
        allowAllUnixSockets: false,
      },
      credentials: { files: [{ path: '~/.aws', mode: 'deny' }] },
    };
    const warnings: string[] = [];
    expect(readSandboxSection(section, 'f.json', warnings)).toStrictEqual(section);
    expect(warnings).toEqual([]);
  });

  it.each<[string, unknown, unknown]>([
    ['sandbox', 'on', undefined],
    ['sandbox', ['on'], undefined],
    ['sandbox.excludedCommands', { excludedCommands: 'npm *' }, {}],
    ['sandbox.excludedCommands', { excludedCommands: [' '] }, { excludedCommands: [] }],
    ['sandbox.ignoreViolations', { ignoreViolations: ['x'] }, {}],
    ['sandbox.ignoreViolations.npm', { ignoreViolations: { npm: 1 } }, { ignoreViolations: {} }],
    ['sandbox.filesystem', { filesystem: ['/'] }, {}],
    ['sandbox.filesystem.denyRead', { filesystem: { denyRead: '/' } }, { filesystem: {} }],
    ['sandbox.network', { network: null }, {}],
    ['sandbox.network.strictAllowlist', { network: { strictAllowlist: 1 } }, { network: {} }],
    ['sandbox.credentials', { credentials: 'x' }, {}],
    ['sandbox.credentials.files', { credentials: { files: '~/.aws' } }, { credentials: {} }],
    ['sandbox.credentials.files', { credentials: { files: ['~/.aws'] } }, { credentials: {} }],
    [
      'sandbox.credentials.envVars',
      { credentials: { envVars: [{ name: 'A', mode: 'show' }, { mode: 'deny' }] } },
      { credentials: {} },
    ],
  ])('says that it ignores a wrong %s: %j', (field, raw, expected) => {
    const warnings: string[] = [];
    expect(readSandboxSection(raw, 'f.json', warnings)).toStrictEqual(expected);
    expect(warnings[0]).toContain(`${field} `);
    expect(warnings[0]).toContain('f.json');
  });

  it('makes a layer of a file with only a sandbox section', () => {
    const warnings: string[] = [];
    const read = readPermissionLayer(
      { sandbox: { enabled: true } },
      'user',
      'u.json',
      '/u',
      warnings
    );
    expect(read).toEqual({
      layer: 'user',
      origin: 'u.json',
      anchor: '/u',
      sandbox: { enabled: true },
    });
  });

  it('resolves sandbox paths by their prefix', () => {
    expect(sandboxSettingsPath('/tmp/build', PROJECT, HOME)).toBe('/tmp/build');
    expect(sandboxSettingsPath('//tmp/build', PROJECT, HOME)).toBe('/tmp/build');
    expect(sandboxSettingsPath('~/.kube', PROJECT, HOME)).toBe('/home/dev/.kube');
    expect(sandboxSettingsPath(' ~ ', PROJECT, HOME)).toBe('/home/dev');
    expect(sandboxSettingsPath('./output', PROJECT, HOME)).toBe('/work/project/output');
    expect(sandboxSettingsPath('output', PROJECT, HOME)).toBe('/work/project/output');
  });
});

describe('sandboxPolicyOf', () => {
  it('takes a boolean from the highest layer and defaults the rest', () => {
    const { policy } = policyOf([
      layer('user', { enabled: false, autoAllowBashIfSandboxed: false }),
      layer('project', { enabled: true }),
    ]);
    expect(policy).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      autoAllow: false,
      allowUnsandboxed: false,
    });
    expect(policyOf([]).policy.enabled).toBe(false);
  });

  it('merges lists across layers, resolving each against its own anchor', () => {
    const { policy } = policyOf([
      layer('user', { filesystem: { allowWrite: ['~/.kube'], denyRead: ['~/.aws'] } }),
      layer('project', {
        excludedCommands: ['docker *'],
        filesystem: { allowWrite: ['./build'], allowRead: ['.'] },
        network: { allowedDomains: ['github.com'], deniedDomains: ['evil.com'] },
      }),
      layer('local', { excludedCommands: ['make *'] }),
    ]);
    expect(policy.excludedCommands).toEqual(['make *', 'docker *']);
    expect(policy.filesystem?.allowWrite).toEqual(['/work/project/build', '/home/dev/.kube']);
    expect(policy.filesystem?.denyRead).toEqual(['/home/dev/.aws']);
    expect(policy.filesystem?.allowRead).toEqual(['/work/project']);
    expect(policy.network?.allowedDomains).toEqual(['github.com']);
    expect(policy.network?.deniedDomains).toEqual(['evil.com']);
  });

  it('adds the paths and domains of Edit, Read and WebFetch rules', () => {
    const { policy } = policyOf([
      layer(
        'project',
        {},
        {
          allow: ['Edit(./generated/**)', 'Edit(src/*.ts)', 'WebFetch(domain:npmjs.org)'],
          deny: ['Read(.env)', 'Edit(//etc/**)', 'WebFetch(domain:*.evil.com)'],
        }
      ),
    ]);
    expect(policy.filesystem?.allowWrite).toEqual(['/work/project/generated']);
    expect(policy.filesystem?.denyRead).toEqual(['/work/project/**/.env']);
    expect(policy.filesystem?.denyWrite).toEqual(['/etc/**']);
    expect(policy.network?.allowedDomains).toEqual(['npmjs.org', '*.npmjs.org']);
    expect(policy.network?.deniedDomains).toEqual(['*.evil.com']);
  });

  it.each([
    ['Read(~)', ['/home/dev']],
    ['Read(~/.aws/**)', ['/home/dev/.aws/**']],
    ['Read(!public.pem)', []],
    ['Read(keys/**)', ['/work/project/**/keys/**']],
    ['Read(keys/a)', ['/work/project/keys/a']],
    ['Read', []],
    ['Read(', []],
  ])('hides from the sandbox what a deny of %s names', (rule, denyRead) => {
    const { filesystem } = policyOf([layer('project', {}, { deny: [rule] })]).policy;
    expect(filesystem).toMatchObject({ denyRead, denyWrite: [], allowWrite: [] });
  });

  it('reads the relative paths of a user rule from the project, and /x from its folder', () => {
    const { filesystem } = policyOf([
      layer('user', {}, { deny: ['Read(.env)', 'Read(./key)', 'Edit(/own)'] }),
    ]).policy;
    expect(filesystem).toMatchObject({
      denyRead: ['/work/project/**/.env', '/work/project/key'],
      denyWrite: ['/user-dir/own'],
    });
  });

  it('takes no path from a rule that allows reading or asks', () => {
    const { filesystem } = policyOf([
      layer('project', {}, { allow: ['Read(./a)'], ask: ['Edit(./a)', 'Read(./a)'] }),
    ]).policy;
    expect(filesystem).toMatchObject({ allowRead: [], allowWrite: [], denyRead: [] });
  });

  it.each([
    ['WebFetch(domain:*)', ['*']],
    ['WebFetch(domain: Evil.com )', ['evil.com', '*.evil.com']],
    ['WebFetch(domain:evil*.com)', []],
    ['WebFetch(domain:evil.com.)', ['evil.com', '*.evil.com']],
    ['WebFetch(domain:пример.com)', ['xn--e1afmkfd.com', '*.xn--e1afmkfd.com']],
    ['WebFetch(domain:evil com)', []],
    ['WebFetch(domain:)', []],
    ['WebFetch(url:evil.com)', []],
    ['WebFetch(evil.com)', []],
  ])('refuses the sandbox the hosts a deny of %s names', (rule, deniedDomains) => {
    const { network } = policyOf([layer('project', {}, { deny: [rule] })]).policy;
    expect(network).toMatchObject({ deniedDomains, allowedDomains: [] });
  });

  it('counts only the rules of managed settings when those say so', () => {
    const rules = { allow: ['Edit(./out)'], deny: ['Read(//secret)', 'Edit(//etc)'] };
    const project = layer(
      'project',
      { filesystem: { allowRead: ['/secret/a'] } },
      { allow: ['Edit(./b)', 'WebFetch(domain:a.com)'], deny: ['WebFetch(domain:b.com)'] }
    );
    const locked = policyOf([
      layer('managed', {}, { ...rules, allowManagedPermissionRulesOnly: true }),
      layer('user', {}, { deny: ['Read(//other)'] }),
      project,
    ]).policy;
    expect(locked.filesystem).toEqual({
      allowWrite: ['/work/project/out'],
      denyWrite: ['/etc'],
      denyRead: ['/secret'],
      allowRead: [],
    });
    expect(locked.network).toMatchObject({ allowedDomains: [], deniedDomains: [] });
    const claimed = policyOf([
      layer('user', {}, { allowManagedPermissionRulesOnly: true }),
      project,
    ]).policy;
    expect(claimed.network?.deniedDomains).toEqual(['b.com', '*.b.com']);
  });

  it('takes every loosening of a repository only while no admin requires the sandbox', () => {
    const loose = layer(
      'project',
      {
        ignoreViolations: { npm: ['/a'] },
        network: { allowUnixSockets: ['./s'], allowLocalBinding: true, allowAllUnixSockets: true },
      },
      { additionalDirectories: ['../shared', '/opt'] }
    );
    const user = layer('user', {
      ignoreViolations: { npm: ['/b'] },
      network: { allowLocalBinding: false },
    });
    expect(policyOf([loose, user]).policy).toMatchObject({
      ignoreViolations: { npm: ['/a', '/b'] },
      filesystem: { allowWrite: ['/work/shared', '/opt'] },
      network: {
        allowUnixSockets: ['/work/project/s'],
        allowLocalBinding: true,
        allowAllUnixSockets: true,
      },
    });
    const required = policyOf([layer('managed', { allowUnsandboxedCommands: false }), loose]);
    expect(required.policy).not.toHaveProperty('ignoreViolations');
    expect(required.policy.filesystem?.allowWrite).toEqual([]);
    expect(required.policy.network).toStrictEqual({
      allowedDomains: [],
      deniedDomains: [],
      strictAllowlist: false,
      allowUnixSockets: [],
    });
  });

  it('lets a repository tighten a required sandbox, and switch it on', () => {
    const managed = layer('managed', { network: { allowManagedDomainsOnly: true } });
    const tight = policyOf([
      managed,
      layer('user', { network: { allowLocalBinding: true } }),
      layer('local', {
        enabled: true,
        network: { allowLocalBinding: false, allowAllUnixSockets: false },
      }),
    ]).policy;
    expect(tight.enabled).toBe(true);
    expect(tight.network).toMatchObject({ allowLocalBinding: false, allowAllUnixSockets: false });
    const enabled = (user: SandboxSettingsFile, own?: SandboxSettingsFile) =>
      policyOf([
        ...(own ? [layer('local', own)] : [managed]),
        layer('user', user),
        layer('project', { enabled: false }),
      ]).policy.enabled;
    expect(enabled({ enabled: true })).toBe(true);
    expect(enabled({ enabled: true }, {})).toBe(false);
  });

  it('counts filesystem.disabled only from managed settings once they set the filesystem', () => {
    const { policy, warnings } = policyOf([
      layer('managed', { filesystem: { disabled: false } }),
      layer('user', { filesystem: { disabled: true } }),
    ]);
    expect(policy.filesystem?.disabled).toBe(false);
    expect(warnings).toEqual([
      'user.json: sandbox.filesystem.disabled cannot be set here, it is ignored',
    ]);
    expect(policyOf([layer('user', { filesystem: { disabled: true } })]).warnings).toEqual([]);
  });

  it('keeps a false allowUnsandboxedCommands of user settings against a project true', () => {
    expect(
      policyOf([
        layer('user', { allowUnsandboxedCommands: false }),
        layer('project', { allowUnsandboxedCommands: true }),
      ]).policy.allowUnsandboxed
    ).toBe(false);
    expect(
      policyOf([layer('project', { allowUnsandboxedCommands: true })]).policy.allowUnsandboxed
    ).toBe(true);
  });

  it('ignores what a repository loosens once the sandbox is admin-required', () => {
    const { policy } = policyOf([
      layer('managed', {
        enabled: true,
        allowUnsandboxedCommands: false,
        excludedCommands: ['npm *'],
      }),
      layer('user', { enabled: true, excludedCommands: ['docker *'] }),
      layer('project', {
        enabled: false,
        excludedCommands: ['curl *'],
        filesystem: { allowWrite: ['/opt'], denyWrite: ['./locked'] },
        network: { allowedDomains: ['repo.example'], allowLocalBinding: true },
        ignoreViolations: { '*': ['/etc'] },
      }),
    ]);
    expect(policy.enabled).toBe(true);
    expect(policy.excludedCommands).toEqual(['npm *', 'docker *']);
    expect(policy.filesystem?.allowWrite).toEqual([]);
    expect(policy.filesystem?.denyWrite).toEqual(['/work/project/locked']);
    expect(policy.network?.allowedDomains).toEqual([]);
    expect(policy.network?.allowLocalBinding).toBeUndefined();
    expect(policy.ignoreViolations).toBeUndefined();
  });

  it('ignores any repository false of failIfUnavailable once the sandbox is admin-required', () => {
    const required = policyOf([
      layer('managed', { enabled: true, allowUnsandboxedCommands: false }),
      layer('project', { failIfUnavailable: false }),
      layer('local', { failIfUnavailable: false }),
    ]);
    expect(required.policy.failIfUnavailable).toBe(true);
    const user = policyOf([
      layer('managed', { enabled: true, allowUnsandboxedCommands: false }),
      layer('user', { failIfUnavailable: false }),
    ]);
    expect(user.policy.failIfUnavailable).toBe(false);
    const free = policyOf([
      layer('user', { enabled: true }),
      layer('project', { failIfUnavailable: false }),
    ]);
    expect(free.policy.failIfUnavailable).toBe(false);
  });

  it('honors only managed domains under allowManagedDomainsOnly, and refuses unknown hosts', () => {
    const { policy } = policyOf([
      layer('managed', {
        network: { allowManagedDomainsOnly: true, allowedDomains: ['corp.example'] },
      }),
      layer('user', {
        network: { allowedDomains: ['github.com'], deniedDomains: ['bad.example'] },
      }),
    ]);
    expect(policy.network).toMatchObject({
      allowedDomains: ['corp.example'],
      deniedDomains: ['bad.example'],
      strictAllowlist: true,
    });
  });

  it('honors only managed allowRead under allowManagedReadPathsOnly', () => {
    const { policy } = policyOf([
      layer('managed', {
        filesystem: { denyRead: ['~/'], allowRead: ['~/work'], allowManagedReadPathsOnly: true },
      }),
      layer('user', { filesystem: { allowRead: ['~/secrets'] } }),
    ]);
    expect(policy.filesystem?.allowRead).toEqual(['/home/dev/work']);
  });

  it('reads strictAllowlist and filesystem.disabled only from trusted files', () => {
    const repo = policyOf([
      layer('project', { network: { strictAllowlist: true }, filesystem: { disabled: true } }),
    ]);
    expect(repo.policy.network?.strictAllowlist).toBe(false);
    expect(repo.policy.filesystem?.disabled).toBeUndefined();
    expect(repo.warnings.join('\n')).toMatch(/strictAllowlist counts only/);
    const user = policyOf([
      layer('user', { network: { strictAllowlist: true }, filesystem: { disabled: true } }),
      layer('project', { network: { allowedDomains: ['repo.example'] } }),
    ]);
    expect(user.policy.network?.strictAllowlist).toBe(true);
    expect(user.policy.network?.allowedDomains).toEqual([]);
    expect(user.policy.filesystem?.disabled).toBe(true);
    const managed = policyOf([
      layer('managed', { filesystem: { denyRead: ['~/.ssh'] } }),
      layer('user', { filesystem: { disabled: true } }),
    ]);
    expect(managed.policy.filesystem?.disabled).toBeUndefined();
  });

  it('drops a repository allowRead or allowWrite under a trusted denyRead', () => {
    const { policy } = policyOf([
      layer('user', { filesystem: { denyRead: ['~/.ssh'] } }),
      layer('project', { filesystem: { allowRead: ['~/.ssh/keys'], allowWrite: ['~/.ssh'] } }),
    ]);
    expect(policy.filesystem?.allowRead).toEqual([]);
    expect(policy.filesystem?.allowWrite).toEqual([]);
  });

  it('counts a Read deny and a credential file for that, but not those of a repository', () => {
    const kept = (denying: PermissionLayerSettings) =>
      policyOf([
        denying,
        layer('local', { filesystem: { allowRead: ['/keys/a', '/other'] } }),
        layer('user', { filesystem: { allowRead: ['/keys/b'] } }),
      ]).policy.filesystem?.allowRead;
    expect(kept(layer('managed', {}, { deny: ['Read(//keys/**)'] }))).toEqual([
      '/other',
      '/keys/b',
    ]);
    const credentials = { files: [{ path: '/keys', mode: 'deny' as const }] };
    expect(kept(layer('managed', { credentials }))).toEqual(['/other', '/keys/b']);
    expect(kept(layer('project', { credentials }))).toEqual(['/keys/a', '/other', '/keys/b']);
  });

  it('drops a repository allowRead that lies under a wildcard trusted denyRead', () => {
    const kept = (deny: string, allow: string) =>
      policyOf([
        layer('user', { filesystem: { denyRead: [deny] } }),
        layer('project', { filesystem: { allowRead: [allow] } }),
      ]).policy.filesystem?.allowRead ?? [];
    expect(kept('/secrets/*', '/secrets/account/token')).toEqual([]);
    expect(kept('/secrets/acc?unt', '/secrets/account/token')).toEqual([]);
    expect(kept('/secrets/[a-c]*', '/secrets/account/token')).toEqual([]);
    expect(kept('/proj/**/.env', '/proj/public/.env')).toEqual([]);
    expect(kept('/secrets/a', '/secrets/*/token')).toEqual([]);
    expect(kept('/proj/**/.env', '/proj/public')).toEqual(['/proj/public']);
    expect(kept('/proj/secrets', '/proj/*.md')).toEqual(['/proj/*.md']);
    expect(kept('/secrets/[!a]*', '/secrets/account/token')).toEqual(['/secrets/account/token']);
    expect(kept('/secrets/[^b]*', '/secrets/account/token')).toEqual([]);
    expect(kept('/secrets/a.*', '/secrets/axb')).toEqual(['/secrets/axb']);
    expect(kept('/secrets/[a', '/secrets/a')).toEqual(['/secrets/a']);
    expect(kept('/secrets/a/**', '/secrets/a')).toEqual([]);
    expect(kept('/secrets/a', '/**/b')).toEqual([]);
    expect(kept('/secrets/a*', '/secrets/*b')).toEqual([]);
    expect(kept('/secrets/a/b', '/secrets/a')).toEqual(['/secrets/a']);
  });

  it('takes bwrapPath and socatPath from managed settings only, and credential files as denyRead', () => {
    const { policy, warnings } = policyOf([
      layer('managed', { bwrapPath: '/opt/bwrap' }),
      layer('user', {
        socatPath: '/opt/socat',
        credentials: {
          files: [{ path: '~/.aws/credentials', mode: 'deny' }],
          envVars: [{ name: 'NPM_TOKEN', mode: 'deny' }],
        },
      }),
    ]);
    expect(policy.bwrapPath).toBe('/opt/bwrap');
    expect(policy.socatPath).toBeUndefined();
    expect(warnings.join('\n')).toMatch(/socatPath counts only from managed/);
    expect(policy.filesystem?.denyRead).toEqual(['/home/dev/.aws/credentials']);
    expect(policy.credentials?.envVars).toEqual(['NPM_TOKEN']);
  });
});

describe('untrustedSandbox', () => {
  it('keeps every setting that tightens the sandbox', () => {
    const tight: SandboxSettingsFile = {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      filesystem: { denyRead: ['a'] },
      network: { allowLocalBinding: false, allowAllUnixSockets: false },
      credentials: { envVars: [{ name: 'A', mode: 'deny' }] },
    };
    expect(untrustedSandbox(tight)).toStrictEqual(tight);
  });

  it('keeps none that loosens it', () => {
    expect(
      untrustedSandbox({
        enabled: false,
        failIfUnavailable: false,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: true,
        excludedCommands: ['a'],
        ignoreViolations: { a: ['b'] },
        bwrapPath: '/a',
        filesystem: { allowWrite: ['/'], allowRead: ['/'], disabled: true },
        network: {
          allowedDomains: ['*'],
          allowUnixSockets: ['/s'],
          allowLocalBinding: true,
          allowAllUnixSockets: true,
        },
      })
    ).toStrictEqual({});
  });
});

describe('loadSandboxPolicy', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-settings-')));
    mkdirSync(join(dir, 'project', '.claude'), { recursive: true });
    mkdirSync(join(dir, 'user'), { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads Claude Code's .claude/settings.json as it is", async () => {
    writeFileSync(
      join(dir, 'project', '.claude', 'settings.json'),
      JSON.stringify({
        permissions: { deny: ['Read(./secrets/**)'] },
        sandbox: {
          enabled: true,
          excludedCommands: ['docker *'],
          filesystem: { allowWrite: ['./out'] },
          network: { allowedDomains: ['github.com', '*.npmjs.org'] },
        },
      })
    );
    writeFileSync(
      join(dir, 'user', 'settings.json'),
      JSON.stringify({
        permissions: { deny: ['Read(.env)'] },
        sandbox: { network: { deniedDomains: ['evil.com'] } },
      })
    );
    const { policy, warnings } = await loadSandboxPolicy(join(dir, 'project'), {
      userDirs: [join(dir, 'user')],
      managedDirs: [],
    });
    expect(warnings).toEqual([]);
    expect(policy).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      excludedCommands: ['docker *'],
      filesystem: {
        allowWrite: [join(dir, 'project', 'out')],
        denyRead: [join(dir, 'project', 'secrets', '**'), join(dir, 'project', '**', '.env')],
      },
      network: { allowedDomains: ['github.com', '*.npmjs.org'], deniedDomains: ['evil.com'] },
    });
  });

  it('drops a repository allowRead that reaches a trusted denyRead through a symlink', async () => {
    const secrets = join(dir, 'secrets');
    mkdirSync(secrets);
    symlinkSync(secrets, join(dir, 'project', 'alias'));
    writeFileSync(
      join(dir, 'user', 'settings.json'),
      JSON.stringify({ sandbox: { filesystem: { denyRead: [secrets] } } })
    );
    writeFileSync(
      join(dir, 'project', '.claude', 'settings.json'),
      JSON.stringify({ sandbox: { filesystem: { allowRead: ['./alias/key', './public'] } } })
    );
    const { policy } = await loadSandboxPolicy(join(dir, 'project'), {
      userDirs: [join(dir, 'user')],
      managedDirs: [],
    });
    expect(policy.filesystem?.allowRead).toEqual([join(dir, 'project', 'public')]);
  });

  it('drops one under a wildcard denyRead whose folder is a symlink', async () => {
    mkdirSync(join(dir, 'secrets'));
    symlinkSync(join(dir, 'secrets'), join(dir, 'alias'));
    writeFileSync(
      join(dir, 'user', 'settings.json'),
      JSON.stringify({ sandbox: { filesystem: { denyRead: [join(dir, 'alias', '*.key')] } } })
    );
    writeFileSync(
      join(dir, 'project', '.claude', 'settings.json'),
      JSON.stringify({
        sandbox: { filesystem: { allowRead: ['../secrets/a.key', '../secrets/a.txt'] } },
      })
    );
    const { policy } = await loadSandboxPolicy(join(dir, 'project'), {
      userDirs: [join(dir, 'user')],
      managedDirs: [],
    });
    expect(policy.filesystem?.allowRead).toEqual([join(dir, 'secrets', 'a.txt')]);
  });

  it('gives the problems of the files and of their merge together', async () => {
    writeFileSync(join(dir, 'user', 'settings.json'), 'not json');
    writeFileSync(
      join(dir, 'project', '.claude', 'settings.json'),
      JSON.stringify({
        permissions: { deny: ['Read(~/.aws)'] },
        sandbox: { network: { strictAllowlist: true } },
      })
    );
    const { policy, warnings } = await loadSandboxPolicy(join(dir, 'project'), {
      userDirs: [join(dir, 'user')],
      managedDirs: [],
      home: HOME,
    });
    expect(warnings).toEqual([
      expect.stringContaining('not valid JSON'),
      expect.stringContaining('strictAllowlist counts only'),
    ]);
    expect(policy.filesystem?.denyRead).toEqual(['/home/dev/.aws']);
  });

  it('keeps only what tightens the sandbox from an untrusted project', async () => {
    writeFileSync(
      join(dir, 'project', '.claude', 'settings.json'),
      JSON.stringify({
        sandbox: {
          enabled: true,
          allowUnsandboxedCommands: true,
          excludedCommands: ['curl *'],
          filesystem: { allowWrite: ['/'], denyWrite: ['./locked'] },
          network: { allowedDomains: ['*'], deniedDomains: ['evil.com'] },
        },
      })
    );
    const { policy } = await loadSandboxPolicy(join(dir, 'project'), {
      userDirs: [join(dir, 'user')],
      managedDirs: [],
      trusted: false,
    });
    expect(policy).toMatchObject({
      enabled: true,
      allowUnsandboxed: false,
      excludedCommands: [],
      filesystem: { allowWrite: [], denyWrite: [join(dir, 'project', 'locked')] },
      network: { allowedDomains: [], deniedDomains: ['evil.com'] },
    });
  });
});
