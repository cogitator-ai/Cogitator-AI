import { describe, expect, it } from 'vitest';
import * as daytona2 from '@daytona/sdk';
import { DaytonaFileNotFoundError } from '@daytona/sdk/v0';
import * as daytona0 from '@daytona/sdk-v0';
import * as vercel5 from '@vercel/sandbox';
import * as vercel4 from '@vercel/sandbox-v4';
import type { DaytonaModuleV0, DaytonaModuleV2 } from '../workspace/remote/daytona-workspace';
import type { VercelSandboxModule } from '../workspace/remote/vercel-workspace';

/** What the workspaces expect of the real packages. The assignments check their types as well. */
describe('the SDK versions the remote workspaces support', () => {
  const daytonaV0: DaytonaModuleV0 = daytona0;
  const daytonaV2: DaytonaModuleV2 = daytona2;
  const vercelV4: VercelSandboxModule = vercel4;
  const vercelV5: VercelSandboxModule = vercel5;

  it('finds the 0.x client of Daytona on the root in 0.x and under v0 in 2.x', () => {
    expect('v0' in daytonaV0.Daytona.prototype).toBe(false);
    const client = new daytonaV0.Daytona({ apiKey: 'k', apiUrl: 'http://127.0.0.1:9/api' });
    expect(client.create).toBeTypeOf('function');

    expect('v0' in daytonaV2.Daytona.prototype).toBe(true);
    const { v0 } = new daytonaV2.Daytona({ apiKey: 'k' });
    expect(v0.create).toBeTypeOf('function');
    expect(v0.get).toBeTypeOf('function');
  });

  it('recognizes a missing file of the v0 client by the root error of 2.x', () => {
    void new daytonaV2.Daytona({ apiKey: 'k' }).v0;
    const missing = new DaytonaFileNotFoundError('missing');
    expect(missing).toBeInstanceOf(daytonaV2.DaytonaNotFoundError);
    expect(new Error('other')).not.toBeInstanceOf(daytonaV2.DaytonaNotFoundError);
  });

  it('tells @vercel/sandbox with runtimes from the versions that ignore them', () => {
    expect('runtime' in vercelV4.Sandbox.prototype).toBe(true);
    expect('runtime' in vercelV5.Sandbox.prototype).toBe(false);
  });
});
