import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { vi } from 'vitest';

export interface FakeDocker {
  /** Every command line it was called with, each with the directory it ran in */
  calls(): Array<{ args: string; cwd: string }>;
  /** Makes the command lines that start with `pattern`, a shell pattern, print `output` */
  answer(pattern: string, output: string): void;
  /** Makes the command lines that start with `pattern`, a shell pattern, fail with `message` */
  fail(pattern: string, message: string): void;
  /** Puts it before every other `docker` on PATH, until the test unstubs its environment */
  install(): void;
  /** Forgets the calls and what it was told to say */
  reset(): void;
}

/** A `docker` in `dir` that writes down how it is called and starts nothing. */
export function fakeDocker(dir: string): FakeDocker {
  const bin = join(dir, 'fake-docker');
  const log = join(bin, 'calls.log');
  const rules = join(bin, 'rules');
  mkdirSync(rules, { recursive: true });
  let count = 0;
  const rule = (pattern: string, stream: 'out' | 'err', text: string): void =>
    writeFileSync(join(rules, `${count++}`.padStart(3, '0')), `${pattern}\n${stream}\n${text}\n`);
  const reset = (): void => {
    writeFileSync(log, '');
    for (const file of readdirSync(rules)) rmSync(join(rules, file));
  };
  reset();
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
printf '%s\\t%s\\n' "$PWD" "$*" >> "${log}"
for file in "${rules}"/*; do
  [ -f "$file" ] || continue
  { read -r pattern; read -r stream; } < "$file"
  case "$*" in
    $pattern*)
      [ "$stream" = err ] || exec tail -n +3 "$file"
      tail -n +3 "$file" >&2
      exit 1 ;;
  esac
done
`
  );
  chmodSync(join(bin, 'docker'), 0o755);
  return {
    calls: () =>
      readFileSync(log, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [cwd, args] = line.split('\t');
          return { cwd, args };
        }),
    answer: (pattern, output) => rule(pattern, 'out', output),
    fail: (pattern, message) => rule(pattern, 'err', message),
    install: () => vi.stubEnv('PATH', [bin, '/usr/bin', '/bin'].join(delimiter)),
    reset,
  };
}
