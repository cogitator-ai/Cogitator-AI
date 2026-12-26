import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isRegistryAuthenticated, registryHost } from '../utils/registry-auth';
import { FakeCli } from './helpers/fake-cli';

describe('registryHost', () => {
  it.each([
    ['ghcr.io/acme', 'ghcr.io'],
    ['https://registry.example.com:5000/team', 'registry.example.com:5000'],
    ['localhost/team', 'localhost'],
    ['registry:5000', 'registry:5000'],
    ['acme', 'docker.io'],
  ])('reads the host of %s as %s', (registry, host) => {
    expect(registryHost(registry)).toBe(host);
  });
});

describe('isRegistryAuthenticated', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deploy-docker-config-'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const writeConfig = (config: unknown) =>
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config));

  it('detects inline auth entries', () => {
    writeConfig({
      auths: { 'ghcr.io': { auth: 'dXNlcjpwYXNz' }, 'quay.io': { identitytoken: 't' } },
    });
    expect(isRegistryAuthenticated('ghcr.io/acme', dir)).toBe(true);
    expect(isRegistryAuthenticated('quay.io/acme', dir)).toBe(true);
    expect(isRegistryAuthenticated('gcr.io/acme', dir)).toBe(false);
  });

  it('reads the Docker config DOCKER_CONFIG points at', () => {
    writeConfig({ auths: { 'ghcr.io': { auth: 'x' } } });
    vi.stubEnv('DOCKER_CONFIG', dir);
    expect(isRegistryAuthenticated('ghcr.io/acme')).toBe(true);
  });

  it.each(['https://index.docker.io/v1/', 'docker.io'])(
    'finds the Docker Hub login of a namespace under %s',
    (key) => {
      writeConfig({ auths: { [key]: { auth: 'x' } } });
      expect(isRegistryAuthenticated('acme', dir)).toBe(true);
    }
  );

  it('is not logged in without a config, with an empty entry or with a malformed file', () => {
    expect(isRegistryAuthenticated('ghcr.io/acme', dir)).toBe(false);
    writeConfig({ auths: { 'ghcr.io': {} } });
    expect(isRegistryAuthenticated('ghcr.io/acme', dir)).toBe(false);
    writeConfig(null);
    expect(isRegistryAuthenticated('ghcr.io/acme', dir)).toBe(false);
    writeFileSync(join(dir, 'config.json'), '{');
    expect(isRegistryAuthenticated('ghcr.io/acme', dir)).toBe(false);
  });

  it('is not logged in when the configured credential helper is not installed', () => {
    writeConfig({ credHelpers: { 'ghcr.io': 'definitely-missing-helper' } });
    expect(isRegistryAuthenticated('ghcr.io/acme', dir)).toBe(false);
  });

  describe.skipIf(process.platform === 'win32')('with a credential helper', () => {
    const cli = new FakeCli();
    beforeEach(() => {
      cli.reset();
      vi.stubEnv('PATH', cli.path);
    });
    afterAll(() => rmSync(cli.root, { recursive: true, force: true }));

    const helperAnswers = (name: string, output: string) =>
      cli.install(`docker-credential-${name}`, [{ match: 'list', output }]);

    it('asks the shared store which registries it holds', () => {
      writeConfig({ auths: { 'ghcr.io': {} }, credsStore: 'store' });
      helperAnswers('store', '{"https://ghcr.io":"dev","https://quay.io":"dev"}');
      expect(isRegistryAuthenticated('ghcr.io/acme', dir)).toBe(true);
      expect(isRegistryAuthenticated('gcr.io/acme', dir)).toBe(false);
      expect(cli.lines()[0]).toBe('docker-credential-store list');
    });

    it('asks the helper of the registry instead of the store or an old inline login', () => {
      writeConfig({
        auths: { 'ghcr.io': { auth: 'stale' } },
        credHelpers: { 'quay.io': 'quay', 'ghcr.io': 'github' },
        credsStore: 'store',
      });
      helperAnswers('store', '{"ghcr.io":"dev"}');
      helperAnswers('github', '{}');
      expect(isRegistryAuthenticated('ghcr.io/acme', dir)).toBe(false);
      expect(cli.lines()).toEqual(['docker-credential-github list']);
    });

    it.each(['not json', '["ghcr.io"]', 'null'])(
      'is not logged in when it answers %s',
      (output) => {
        writeConfig({ credsStore: 'store' });
        helperAnswers('store', output);
        expect(isRegistryAuthenticated('ghcr.io/acme', dir)).toBe(false);
      }
    );
  });
});
