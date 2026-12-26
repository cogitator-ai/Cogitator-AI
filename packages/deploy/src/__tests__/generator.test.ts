import { describe, it, expect } from 'vitest';
import type { DeployConfig } from '@cogitator-ai/types';
import { ArtifactGenerator } from '../generator';

function generate(config: DeployConfig, hasTypeScript = true) {
  const artifacts = new ArtifactGenerator().generate(config, { hasTypeScript });
  return {
    outputDir: artifacts.outputDir,
    files: Object.fromEntries(artifacts.files.map((file) => [file.path, file.content])),
  };
}

describe('ArtifactGenerator', () => {
  it('writes the files of its target only', () => {
    const shared = ['.dockerignore', 'Dockerfile', 'Dockerfile.dockerignore'];
    const docker = generate({ target: 'docker', port: 3000 });
    expect(Object.keys(docker.files).sort()).toEqual([...shared, 'docker-compose.prod.yml']);
    expect(docker.outputDir).toBe('.cogitator');

    const fly = generate({ target: 'fly', port: 3000 });
    expect(Object.keys(fly.files).sort()).toEqual([...shared, 'fly.toml']);
  });

  it('keeps secrets, installs and local data out of both build contexts', () => {
    const { files } = generate({ volumes: [{ path: './data/' }, { path: '/var/lib/x' }] });
    const ignored = files['Dockerfile.dockerignore'].split('\n');
    expect(ignored).toEqual(
      expect.arrayContaining([
        '.env',
        '.env.*',
        '**/.env',
        '**/.env.*',
        'node_modules',
        '.git',
        '.pnp.cjs',
        '.pnp.loader.mjs',
        '.yarn/cache',
        '.yarn/install-state.gz',
        'data',
      ])
    );
    expect(ignored).not.toContain('.yarn');
    expect(ignored).not.toContain('/var/lib/x');
    expect(files['.dockerignore']).toBe(files['Dockerfile.dockerignore']);
  });

  it('builds a JavaScript project in one stage', () => {
    const dockerfile = generate({ port: 4000 }, false).files.Dockerfile;
    expect(dockerfile).not.toContain('AS builder');
    expect(dockerfile).toContain('CMD ["node","src/server.js"]');
    expect(dockerfile).toContain('EXPOSE 4000');
    expect(dockerfile).toContain('--prod');
  });
});
