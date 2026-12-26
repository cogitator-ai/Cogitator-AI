import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface RecordedCall {
  command: string;
  args: string[];
  stdin: string;
  env: Record<string, string>;
}

export interface FakeAnswer {
  /** Beginning of the arguments, joined with spaces, this answer is for */
  match: string;
  output?: string;
  error?: string;
  /** Answer from the second matching call on, the first one gets `output` */
  then?: string;
}

/**
 * Stand-ins for `docker`, `flyctl` and the credential helpers on a `PATH` of
 * their own: each records its arguments, stdin and environment, and answers
 * what the test told it to. One executable serves every name and test, since
 * macOS inspects each new one on its first run.
 */
export class FakeCli {
  readonly root = mkdtempSync(join(tmpdir(), 'deploy-cli-'));
  private readonly bin = join(this.root, 'bin');
  private readonly state = join(this.root, 'state');

  constructor() {
    mkdirSync(this.bin);
    const script = [
      '#!/bin/sh',
      `state='${this.state}'`,
      'name=${0##*/}',
      'n=1000',
      'while [ -e "$state/$n.args" ]; do n=$((n + 1)); done',
      'cat > "$state/$n.stdin"',
      'env > "$state/$n.env"',
      `printf '%s\\0' "$name" "$@" > "$state/$n.args"`,
      '. "$state/$name.answers"',
      '',
    ].join('\n');
    writeFileSync(join(this.root, 'fake'), script);
    chmodSync(join(this.root, 'fake'), 0o755);
    this.reset();
  }

  /** `PATH` with the fakes in front of the shell utilities they use. */
  get path(): string {
    return `${this.bin}:/usr/bin:/bin`;
  }

  /** Forgets the calls, the answers and the installed commands. */
  reset(): void {
    rmSync(this.bin, { recursive: true });
    mkdirSync(this.bin);
    rmSync(this.state, { recursive: true, force: true });
    mkdirSync(this.state);
  }

  /** Puts `command` on the `PATH`, or replaces its answers. */
  install(command: string, answers: readonly FakeAnswer[] = []): void {
    const cases = answers.map((answer, index) => {
      const file = join(this.state, `${command}-${index}`);
      writeFileSync(`${file}.out`, answer.output ?? '');
      writeFileSync(`${file}.err`, answer.error ?? '');
      writeFileSync(`${file}.then`, answer.then ?? answer.output ?? '');
      return [
        `  '${answer.match}'*)`,
        `    if [ -e '${file}.seen' ]; then cat '${file}.then'; else cat '${file}.out'; fi`,
        `    : > '${file}.seen'`,
        `    cat '${file}.err' >&2`,
        `    exit ${answer.error ? 1 : 0} ;;`,
      ].join('\n');
    });
    writeFileSync(
      join(this.state, `${command}.answers`),
      cases.length > 0 ? `case "$*" in\n${cases.join('\n')}\nesac\n` : ':\n'
    );
    const link = join(this.bin, command);
    if (!existsSync(link)) symlinkSync(join(this.root, 'fake'), link);
  }

  recorded(): RecordedCall[] {
    const calls: RecordedCall[] = [];
    for (let n = 1000; ; n++) {
      const base = join(this.state, String(n));
      if (!existsSync(`${base}.args`)) return calls;
      const [command = '', ...args] = readFileSync(`${base}.args`, 'utf-8')
        .split('\0')
        .slice(0, -1);
      calls.push({
        command,
        args,
        stdin: readFileSync(`${base}.stdin`, 'utf-8'),
        env: Object.fromEntries(
          readFileSync(`${base}.env`, 'utf-8')
            .split('\n')
            .filter((line) => line.includes('='))
            .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
        ),
      });
    }
  }

  /** Every call as one line, for order and for what must not have run. */
  lines(): string[] {
    return this.recorded().map((call) => [call.command, ...call.args].join(' '));
  }
}
