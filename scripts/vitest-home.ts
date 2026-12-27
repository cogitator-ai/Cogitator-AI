import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const PREFIX = 'cogi-home-';

/**
 * Gives a run of unit tests a home folder of its own, so no test reads the settings of whoever runs
 * it or writes to their `~/.cogitator`
 */
export default function setup(): () => void {
  const { HOME, USERPROFILE } = process.env;
  const temp = realpathSync(tmpdir());
  const own = mkdtempSync(join(temp, PREFIX));
  process.env.HOME = own;
  process.env.USERPROFILE = own;

  return () => {
    restore('HOME', HOME);
    restore('USERPROFILE', USERPROFILE);
    if (dirname(own) !== temp || !basename(own).startsWith(PREFIX)) return;
    rmSync(own, { recursive: true, force: true, maxRetries: 3 });
  };
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
