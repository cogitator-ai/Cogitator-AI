import { Command } from 'commander';
import type { BridgeHost } from '@cogitator-ai/bridge';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { basename, dirname, resolve as resolvePath } from 'node:path';
import ora from 'ora';
import chalk from 'chalk';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  AssistantConfigSchema,
  RuntimeBuilder,
  type AssistantConfigOutput,
  type BuiltRuntime,
} from '@cogitator-ai/channels';
import { log } from '../utils/logger.js';
import { hostBridgeInDaemon } from '../utils/bridge-host.js';
import { CommandError, exitWithFailure, examplesHelp } from '../utils/cli.js';
import { findDockerCompose, checkDocker, composePs, type ComposeService } from '../utils/docker.js';
import { loadDotenvInto } from '../utils/env.js';
import {
  describeConfigIssues,
  detectConfigKind,
  findProjectConfig,
  readConfigKind,
  runtimeConfigMessage,
} from '../utils/project-config.js';

export const RESTART_EXIT_CODE = 78;

/**
 * `./cogitator.yml` (or `.yaml`) when it is an assistant config. A runtime config of a
 * code-first project (`@cogitator-ai/config`) is not one: its project runs it.
 */
export function findAssistantConfig(cwd: string = process.cwd()): string | null {
  const configPath = findProjectConfig(cwd);
  return configPath && readConfigKind(configPath) === 'assistant' ? configPath : null;
}

export function loadAssistantConfig(configPath: string): AssistantConfigOutput {
  const raw: unknown = parseYaml(readFileSync(configPath, 'utf-8'));
  if (detectConfigKind(raw) === 'runtime') {
    throw new Error(runtimeConfigMessage(configPath));
  }
  const result = AssistantConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(
      `Invalid assistant config in ${configPath}:\n${describeConfigIssues(result.error)}`
    );
  }
  return result.data;
}

function exitCodeFor(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal) return 128 + (osConstants.signals[signal] ?? 0);
  return 0;
}

/**
 * Load the `.env` next to the assistant config into `target` (the process environment by
 * default) without overriding variables that are already set. Built-in tools such as
 * `web_search` and `github_api` read their keys from `process.env`, so the file must land there.
 */
export function loadAssistantEnv(
  configPath: string,
  target: NodeJS.ProcessEnv = process.env
): void {
  loadDotenvInto(resolvePath(dirname(configPath), '.env'), target);
}

async function startFromConfig(configPath: string): Promise<void> {
  const config = loadAssistantConfig(configPath);
  loadAssistantEnv(configPath);
  const env: Record<string, string | undefined> = { ...process.env };

  log.info(`Loading ${configPath}...`);
  const spinner = ora('Building runtime...').start();

  let runtime: BuiltRuntime;
  try {
    const builder = new RuntimeBuilder(config, env, {
      configPath,
      configHelpers: {
        parseYaml,
        stringifyYaml: (o: unknown) => stringifyYaml(o, { lineWidth: 120 }),
        validateConfig: (o: unknown) => AssistantConfigSchema.parse(o),
      },
    });
    runtime = await builder.build();
  } catch (error) {
    spinner.fail('Failed to build runtime');
    throw error;
  }
  spinner.succeed('Runtime built');

  let stopping = false;
  let bridge: BridgeHost | undefined;
  const shutdown = async (exitCode: number) => {
    if (stopping) {
      log.warn('Stopping now, without waiting for the answers in progress');
      process.exit(exitCode || 1);
    }
    stopping = true;
    console.log();
    const stopSpinner = ora(
      'Shutting down, answering what is queued (press Ctrl-C again to quit now)...'
    ).start();
    try {
      await bridge?.close();
      await runtime.cleanup();
      stopSpinner.succeed('Stopped');
    } catch (error) {
      stopSpinner.fail(`Shutdown error: ${error instanceof Error ? error.message : String(error)}`);
      exitCode = exitCode || 1;
    }
    process.exit(exitCode);
  };

  const received = new Set<StopSignal>();
  const onSignal = (signal: StopSignal) => {
    const passedOn = received.size > 0 && !received.has(signal);
    received.add(signal);
    if (!passedOn) void shutdown(0);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  try {
    await runtime.gateway.start();
  } catch (error) {
    log.error(`Failed to start channels: ${error instanceof Error ? error.message : error}`);
    await shutdown(1);
    return;
  }

  bridge = await hostBridgeInDaemon();

  const channelTypes = runtime.gateway.stats.connectedChannels;

  console.log();
  log.success(`Assistant "${config.name}" is running`);
  console.log();
  log.dim('  Model:    ' + config.llm.model);
  if (channelTypes.length > 0) {
    log.dim('  Channels: ' + channelTypes.join(', '));
  } else {
    log.warn('No channels are running: set their tokens in .env');
  }
  log.dim('  Memory:   ' + config.memory.adapter);
  console.log();
  log.dim('Press Ctrl+C to stop');
}

type StopSignal = 'SIGINT' | 'SIGTERM';

/**
 * A terminal and systemd signal the whole process group, so the assistant often has the signal
 * already when the supervisor passes it on. It is passed on as the other one: the assistant takes
 * one of each as a single request to stop, and quits at once only when the same one comes again.
 */
const PASSED_ON_AS: Record<StopSignal, StopSignal> = { SIGINT: 'SIGTERM', SIGTERM: 'SIGINT' };

function startWithAutoRestart(configPath: string): void {
  let child: ChildProcess | null = null;
  let asked: StopSignal | undefined;

  const forward = (signal: StopSignal) => {
    asked = signal;
    if (child?.exitCode === null) child.kill(PASSED_ON_AS[signal]);
    else process.exit(0);
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  const launch = () => {
    child = spawn(
      process.execPath,
      [process.argv[1], 'up', '--no-restart-loop', '--config', configPath],
      { stdio: 'inherit', env: process.env }
    );

    child.on('error', (error) => {
      exitWithFailure(new CommandError(`Failed to start assistant process: ${error.message}`));
    });

    child.on('exit', (code, signal) => {
      if (!asked && code === RESTART_EXIT_CODE) {
        log.info('Restarting assistant...');
        console.log();
        launch();
        return;
      }
      process.exit(exitCodeFor(code, asked && signal === PASSED_ON_AS[asked] ? asked : signal));
    });
  };

  launch();
}

async function startAssistant(configPath: string, restartLoop: boolean): Promise<void> {
  try {
    if (!restartLoop) {
      await startFromConfig(configPath);
      return;
    }
    loadAssistantConfig(configPath);
    startWithAutoRestart(configPath);
  } catch (error) {
    throw new CommandError(error instanceof Error ? error.message : String(error));
  }
}

function printComposeServices(composeDir: string): void {
  let services: ComposeService[];
  try {
    services = composePs(composeDir);
  } catch (error) {
    log.warn('Could not read service status');
    log.dim(error instanceof Error ? error.message.split('\n')[0] : String(error));
    return;
  }

  console.log();
  log.success('Cogitator services are running:');
  console.log();

  for (const svc of services) {
    const stateIcon = svc.State === 'running' ? chalk.green('●') : chalk.yellow('○');
    const ports = svc.ports.length > 0 ? chalk.dim(`  ${svc.ports.join(', ')}`) : '';
    console.log(`  ${stateIcon} ${svc.Name} - ${svc.Status}${ports}`);
  }
}

async function startComposeServices(
  options: { detach: boolean; pull?: boolean },
  runtimeConfig: string | null
) {
  const composePath = findDockerCompose();
  if (!composePath) {
    if (runtimeConfig) {
      throw new CommandError(runtimeConfigMessage(runtimeConfig), {
        hints: ['No docker-compose.yml found either, so there are no services to start'],
      });
    }
    throw new CommandError('No cogitator.yml or docker-compose.yml found', {
      hints: ['Run "cogitator wizard" to create an assistant config'],
    });
  }

  if (runtimeConfig) {
    log.dim(
      `${basename(runtimeConfig)} is your project's runtime config (loaded by its code), not an assistant`
    );
  }
  log.info('Starting Cogitator services...');

  if (!checkDocker()) {
    throw new CommandError('Docker is not installed or not running', {
      hints: ['Install Docker: https://docs.docker.com/get-docker/'],
    });
  }

  const composeDir = dirname(composePath);
  log.dim(`Using: ${composePath}`);

  if (options.pull) {
    const pullSpinner = ora('Pulling latest images...').start();
    try {
      execFileSync('docker', ['compose', 'pull'], { cwd: composeDir, stdio: 'pipe' });
      pullSpinner.succeed('Images pulled');
    } catch (error) {
      pullSpinner.fail('Failed to pull images');
      log.error(error instanceof Error ? error.message : String(error));
    }
  }

  if (!options.detach) {
    const proc = spawn('docker', ['compose', 'up'], { cwd: composeDir, stdio: 'inherit' });
    proc.on('error', (error) => {
      exitWithFailure(new CommandError(`Failed to run docker compose up: ${error.message}`));
    });
    proc.on('exit', (code, signal) => process.exit(exitCodeFor(code, signal)));
    return;
  }

  const spinner = ora('Starting services...').start();
  try {
    execFileSync('docker', ['compose', 'up', '-d'], { cwd: composeDir, stdio: 'pipe' });
    spinner.succeed('Services started');
  } catch (error) {
    spinner.fail('Failed to start services');
    throw new CommandError(error instanceof Error ? error.message : String(error));
  }

  printComposeServices(composeDir);

  console.log();
  log.dim('Commands:');
  console.log('  cogitator status   - Show service status');
  console.log('  cogitator logs -f  - Follow service logs');
  console.log('  cogitator down     - Stop services');
  console.log();
}

export const upCommand = new Command('up')
  .description('Start assistant from cogitator.yml, or Docker Compose services')
  .option('-c, --config <path>', 'Assistant config file (default: ./cogitator.yml)')
  .option('-d, --detach', 'Run Docker services in background (default)', true)
  .option('--no-detach', 'Run Docker services in foreground')
  .option('--pull', 'Pull latest images before starting')
  .option(
    '--no-restart-loop',
    'Do not supervise the assistant for restarts (/restart, self-config updates)'
  )
  .addHelpText(
    'after',
    examplesHelp([
      ['cogitator up', 'start the assistant of cogitator.yml, or the compose services'],
      ['cogitator up --no-detach', 'keep the services in the foreground'],
      ['cogitator up --pull', 'pull newer images first'],
    ])
  )
  .action(
    async (options: { config?: string; detach: boolean; pull?: boolean; restartLoop: boolean }) => {
      if (options.config) {
        const explicit = resolvePath(process.cwd(), options.config);
        if (!existsSync(explicit)) {
          throw new CommandError(`Config not found: ${explicit}`);
        }
        await startAssistant(explicit, options.restartLoop);
        return;
      }

      const assistantConfig = findAssistantConfig();
      if (assistantConfig) {
        await startAssistant(assistantConfig, options.restartLoop);
        return;
      }

      await startComposeServices(options, findProjectConfig());
    }
  );

export const downCommand = new Command('down')
  .description('Stop Docker services')
  .option('-v, --volumes', 'Remove volumes (deletes data)')
  .addHelpText(
    'after',
    examplesHelp([
      ['cogitator down', 'stop the services'],
      ['cogitator down --volumes', 'stop them and delete their data'],
    ])
  )
  .action((options: { volumes?: boolean }) => {
    const composePath = findDockerCompose();
    if (!composePath) {
      throw new CommandError('No docker-compose.yml found');
    }

    const composeDir = dirname(composePath);
    const spinner = ora('Stopping services...').start();

    try {
      const args = ['compose', 'down'];
      if (options.volumes) args.push('-v');
      execFileSync('docker', args, { cwd: composeDir, stdio: 'pipe' });
      spinner.succeed('Services stopped');
    } catch (error) {
      spinner.fail('Failed to stop services');
      throw new CommandError(error instanceof Error ? error.message : String(error));
    }
  });
