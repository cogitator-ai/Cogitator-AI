import type { DeployConfig } from '@cogitator-ai/types';
import { healthPath, servesHttp } from './health.js';

/**
 * The package manager a Dockerfile installs with. `yarn` is Yarn 1 (classic),
 * `yarn-berry` is Yarn 2 and later.
 */
export type DockerfilePackageManager = 'pnpm' | 'npm' | 'yarn' | 'yarn-berry' | 'bun';

/** How a Yarn Plug'n'Play project resolves its packages at runtime. */
export interface PlugAndPlay {
  /** Whether Yarn writes `.pnp.loader.mjs`, which ES modules need to resolve packages. */
  esmLoader: boolean;
}

export interface DockerfileOptions {
  config: DeployConfig;
  hasTypeScript: boolean;
  packageManager?: DockerfilePackageManager;
  hasLockfile?: boolean;
  hasBuildScript?: boolean;
  startCommand?: string[];
  /** Project files the install step reads, copied with package.json before it runs, directories with a trailing slash */
  installFiles?: string[];
  /** Version from the `packageManager` field of package.json */
  packageManagerVersion?: string;
  /**
   * Yarn Plug'n'Play: the package archives are installed into the project's
   * .yarn/cache so they ship in the image (the global cache is a build cache
   * mount), and the app starts with the PnP resolver loaded.
   */
  plugAndPlay?: PlugAndPlay;
}

export const NODE_IMAGE = 'node:24-alpine';
export const BUN_IMAGE = 'oven/bun:1-alpine';

const DEFAULT_INSTALL_FILES: Record<DockerfilePackageManager, readonly string[]> = {
  pnpm: ['pnpm-lock.yaml*'],
  npm: ['package-lock.json*'],
  yarn: ['yarn.lock*'],
  'yarn-berry': ['yarn.lock*', '.yarnrc.yml*'],
  bun: ['bun.lock*'],
};

/** Where each package manager keeps its download cache, mounted as a BuildKit cache across builds. */
const CACHE_DIRS: Record<DockerfilePackageManager, string> = {
  pnpm: '/root/.local/share/pnpm/store',
  npm: '/root/.npm',
  yarn: '/usr/local/share/.cache/yarn',
  'yarn-berry': '/root/.yarn/berry/cache',
  bun: '/root/.bun/install/cache',
};

interface InstallSteps {
  copy: string[];
  /** Every dependency, for the build. */
  install: string;
  /** Production dependencies only, for an image that does not build. */
  installProd: string;
  /** Drops the dev dependencies the build needed from an installed tree, in place. */
  prune?: string;
  build: string;
}

/** A `COPY` instruction, in its JSON form when a path has a space, which separates paths otherwise. */
function copyFiles(sources: readonly string[], target: string): string {
  const paths = [...sources, target];
  return paths.some((path) => /\s/.test(path))
    ? `COPY ${JSON.stringify(paths)}`
    : `COPY ${paths.join(' ')}`;
}

/** Edits that take the registry credentials out of a file the install reads. */
const CREDENTIAL_EDITS: Record<string, string> = {
  '.npmrc': '/_auth|[Pp]assword|[Tt]oken/d',
  '.yarnrc.yml': 's/(npmAuth(Token|Ident)):.*/\\1: ""/',
  'bunfig.toml': '/[Pp]assword|[Tt]oken/d',
};

/**
 * Takes registry credentials out of the installed tree. The install needs them, the image must
 * not carry them: a stage before the runtime one runs this, so no layer of the image has them.
 */
function stripCredentials(files: readonly string[] | undefined): string[] {
  return Object.entries(CREDENTIAL_EDITS)
    .filter(([file]) => files?.includes(file))
    .map(([file, edit]) => `RUN sed -i -E '${edit}' ${file}`);
}

function copyInstallFiles(
  pm: DockerfilePackageManager,
  files: readonly string[] | undefined
): string[] {
  if (!files) return [`COPY package.json ${DEFAULT_INSTALL_FILES[pm].join(' ')} ./`];
  const directories = files.filter((file) => file.endsWith('/')).map((dir) => dir.slice(0, -1));
  const plain = files.filter((file) => !file.endsWith('/'));
  return [
    copyFiles(['package.json', ...plain], './'),
    ...directories.map((dir) => copyFiles([dir], `./${dir}`)),
  ];
}

function cached(pm: DockerfilePackageManager, command: string): string {
  return `RUN --mount=type=cache,id=${pm},target=${CACHE_DIRS[pm]} ${command}`;
}

function installSteps(options: DockerfileOptions, pm: DockerfilePackageManager): InstallSteps {
  const locked = options.hasLockfile ?? true;
  const copy = copyInstallFiles(pm, options.installFiles);
  switch (pm) {
    case 'pnpm': {
      const frozen = locked ? ' --frozen-lockfile' : '';
      return {
        copy,
        install: cached(pm, `pnpm install${frozen}`),
        installProd: cached(pm, `pnpm install${frozen} --prod`),
        prune: cached(pm, 'pnpm prune --prod --ignore-scripts'),
        build: 'RUN pnpm run build',
      };
    }
    case 'yarn': {
      const frozen = locked ? ' --frozen-lockfile' : '';
      return {
        copy,
        install: cached(pm, `yarn install${frozen}`),
        installProd: cached(pm, `yarn install${frozen} --production`),
        prune: cached(pm, `yarn install${frozen} --production --ignore-scripts --prefer-offline`),
        build: 'RUN yarn run build',
      };
    }
    case 'yarn-berry': {
      const local = options.plugAndPlay ? 'YARN_ENABLE_GLOBAL_CACHE=false ' : '';
      const install = cached(pm, `${local}yarn install${locked ? ' --immutable' : ''}`);
      const focusable = Number.parseInt(options.packageManagerVersion ?? '', 10) >= 4;
      const focus = cached(pm, `${local}yarn workspaces focus --all --production`);
      const prune = options.plugAndPlay
        ? cached(pm, `rm -rf .yarn/cache && ${local}yarn workspaces focus --all --production`)
        : focus;
      return {
        copy,
        install,
        installProd: focusable ? focus : install,
        ...(focusable && { prune }),
        build: 'RUN yarn run build',
      };
    }
    case 'bun': {
      const frozen = locked ? ' --frozen-lockfile' : '';
      return {
        copy,
        install: cached(pm, `bun install${frozen}`),
        installProd: cached(pm, `bun install${frozen} --production`),
        prune: cached(pm, `rm -rf node_modules && bun install${frozen} --production`),
        build: 'RUN bun run build',
      };
    }
    case 'npm':
      return {
        copy,
        install: cached(pm, locked ? 'npm ci' : 'npm install'),
        installProd: cached(pm, locked ? 'npm ci --omit=dev' : 'npm install --omit=dev'),
        prune: cached(pm, 'npm prune --omit=dev'),
        build: 'RUN npm run build',
      };
  }
}

/** `text` as one word of a shell command. */
function shellWord(text: string): string {
  return /^[\w./:%@+=,-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * The image's HEALTHCHECK. It probes 127.0.0.1 rather than `localhost`: inside an Alpine image
 * `localhost` resolves to `::1` first, which a server bound to `0.0.0.0` (IPv4 only) refuses,
 * while a dual-stack server answers on 127.0.0.1 too.
 */
function healthcheck(config: DeployConfig, port: number): string | undefined {
  const path = healthPath(config);
  if (!path) return undefined;
  const interval = config.health?.interval ?? '30s';
  const timeout = config.health?.timeout ?? '5s';
  const url = shellWord(`http://127.0.0.1:${port}${path}`);
  return `HEALTHCHECK --interval=${interval} --timeout=${timeout} CMD wget -q --spider ${url} || exit 1`;
}

function lines(...entries: (string | undefined | false)[]): string {
  return entries.filter((entry): entry is string => typeof entry === 'string').join('\n') + '\n';
}

/**
 * A production image: dependencies installed from the lockfile with the
 * package manager's cache kept between builds, TypeScript built in a builder
 * stage that then drops its dev dependencies, and a runtime stage that runs as
 * the image's unprivileged user under tini, so signals reach the app and child
 * processes (MCP servers, sandboxes) are reaped. The image follows what runs
 * the app: Bun's image for `bun` start commands, Node's otherwise, with Bun
 * and node-gyp added for a Node app whose package manager is Bun.
 */
export function generateDockerfile(options: DockerfileOptions): string {
  const { config, hasTypeScript } = options;
  const pm = options.packageManager ?? 'pnpm';
  const bun = options.startCommand ? options.startCommand[0] === 'bun' : pm === 'bun';
  const image = bun ? BUN_IMAGE : NODE_IMAGE;
  const user = bun ? 'bun' : 'node';
  const runtime = bun ? 'bun' : 'node';
  const bunOnNode = pm === 'bun' && !bun;
  const steps = installSteps(options, pm);
  const startCommand = options.startCommand ?? [
    runtime,
    hasTypeScript ? 'dist/server.js' : 'src/server.js',
  ];
  const http = servesHttp(config);
  const port = config.port ?? 3000;
  const pnpResolver =
    options.plugAndPlay && pm === 'yarn-berry' && !bun && startCommand[0] !== 'yarn'
      ? `NODE_OPTIONS="--require /app/.pnp.cjs${options.plugAndPlay.esmLoader ? ' --experimental-loader file:///app/.pnp.loader.mjs' : ''}"`
      : undefined;
  const env = [
    'ENV NODE_ENV=production',
    http ? `PORT=${port}` : undefined,
    startCommand[0] === 'npm' ? 'NPM_CONFIG_UPDATE_NOTIFIER=false' : undefined,
    pnpResolver,
  ]
    .filter((entry) => entry !== undefined)
    .join(' ');
  const corepack = pm === 'pnpm' || pm === 'yarn' || pm === 'yarn-berry';

  const base = [
    `FROM ${image} AS base`,
    'WORKDIR /app',
    corepack ? 'RUN corepack enable' : undefined,
    bunOnNode ? `COPY --from=${BUN_IMAGE} /usr/local/bin/bun /usr/local/bin/bun` : undefined,
  ];
  const runtimeStage = (copy: string[]) => [
    'FROM base AS runtime',
    'RUN apk add --no-cache tini && chown ' + user + ':' + user + ' /app',
    env,
    ...copy,
    `USER ${user}`,
    http ? `EXPOSE ${port}` : undefined,
    http ? healthcheck(config, port) : undefined,
    'ENTRYPOINT ["/sbin/tini", "--"]',
    `CMD ${JSON.stringify(startCommand)}`,
  ];

  const strip = stripCredentials(options.installFiles);

  if (!hasTypeScript) {
    const source = strip.length > 0 ? ['', 'FROM base AS source', 'COPY . .', ...strip] : [];
    return lines(
      '# syntax=docker/dockerfile:1',
      ...base,
      '',
      'FROM base AS deps',
      ...steps.copy,
      steps.installProd,
      ...strip,
      ...source,
      '',
      ...runtimeStage([
        `COPY --from=deps --chown=${user}:${user} /app ./`,
        source.length > 0
          ? `COPY --from=source --chown=${user}:${user} /app ./`
          : `COPY --chown=${user}:${user} . .`,
      ])
    );
  }

  return lines(
    '# syntax=docker/dockerfile:1',
    ...base,
    '',
    'FROM base AS builder',
    bunOnNode
      ? 'RUN apk add --no-cache python3 make g++ && npm install -g node-gyp'
      : 'RUN apk add --no-cache python3 make g++',
    ...steps.copy,
    steps.install,
    'COPY . .',
    options.hasBuildScript === false ? undefined : steps.build,
    steps.prune,
    ...strip,
    '',
    ...runtimeStage([`COPY --from=builder --chown=${user}:${user} /app ./`])
  );
}
