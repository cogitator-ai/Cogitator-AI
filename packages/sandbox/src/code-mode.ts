import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { CodeModeLimits } from '@cogitator-ai/types';
import { z } from 'zod';

const docker = promisify(execFile);
const MAX_SOURCE_BYTES = 64 * 1024;
const MAX_WIRE_BYTES = 1024 * 1024;

const limits = z.strictObject({
  image: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/@:-]*$/)
    .default('node:22'),
  timeoutMs: z.number().int().positive().max(300_000).default(30_000),
  maxCalls: z.number().int().positive().max(100).default(20),
  maxBytes: z
    .number()
    .int()
    .positive()
    .max(MAX_WIRE_BYTES)
    .default(128 * 1024),
});

export interface CodeModeRequest {
  code: string;
  limits?: CodeModeLimits;
  signal?: AbortSignal;
  /** The host must authorize each request. Everything on the wire is untrusted. */
  invoke(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export class CodeModeToolError extends Error {}

const message = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('call'),
    id: z.number().int().positive(),
    name: z.string().min(1).max(256),
    args: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({ kind: z.literal('done'), value: z.json() }),
]);

/** This program runs only in the disposable container. stdout is the RPC channel. */
const guest = String.raw`
import { createInterface } from 'node:readline';
import * as nodeModule from 'node:module';
const { stripTypeScriptTypes } = nodeModule;
if (typeof stripTypeScriptTypes !== 'function') process.exit(78);
const input = createInterface({input:process.stdin,terminal:false})[Symbol.asyncIterator]();
const send = value => process.stdout.write(JSON.stringify(value)+'\n');
const {code} = JSON.parse((await input.next()).value);
const waiting = new Map();
let next = 0;
const tools = new Proxy(Object.create(null), {
  get: (_, name) => (args={}) => new Promise((resolve,reject) => {
    const id=++next;
    waiting.set(id,{resolve,reject});
    send({kind:'call',id,name,args});
  })
});
async function listen(){
  for await (const line of input) {
    const {id,value,error}=JSON.parse(line);
    const call=waiting.get(id);
    waiting.delete(id);
    if(error) call.reject(new Error(error)); else call.resolve(value);
  }
}
listen().catch(()=>process.exit(1));
const AsyncFunction = (async()=>{}).constructor;
const body = stripTypeScriptTypes('async function run(tools) {\n'+code+'\n}\n');
const run = new AsyncFunction('tools',body+'\nreturn run(tools)');
const result = await run(tools);
while (waiting.size) await new Promise(resolve=>setTimeout(resolve,5));
send({kind:'done',value:result===undefined?null:result});
`;

async function exchange(
  name: string,
  request: CodeModeRequest,
  bounds: Required<CodeModeLimits>,
  signal: AbortSignal
): Promise<unknown> {
  const child = spawn('docker', ['start', '-ia', name], {
    stdio: ['pipe', 'pipe', 'ignore'],
    signal,
    killSignal: 'SIGKILL',
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  child.stdin.on('error', () => child.kill('SIGKILL'));
  child.stdin.write(JSON.stringify({ code: request.code }) + '\n');
  let calls = 0;
  let bytes = 0;
  let buffer = '';
  let complete = false;
  let result: unknown;
  try {
    child.stdout.setEncoding('utf8');
    for await (const chunk of child.stdout) {
      signal.throwIfAborted();
      if (typeof chunk !== 'string') throw new Error('Invalid Code Mode stream');
      bytes += Buffer.byteLength(chunk);
      if (bytes > bounds.maxBytes) throw new Error('Code Mode byte limit exceeded');
      buffer += chunk;
      let end = buffer.indexOf('\n');
      while (end !== -1) {
        if (complete) throw new Error('Unexpected output after Code Mode result');
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf('\n');
        let dataOnWire: unknown;
        try {
          dataOnWire = JSON.parse(line);
        } catch {
          throw new Error('Invalid Code Mode JSON');
        }
        const read = message.safeParse(dataOnWire);
        if (!read.success) throw new Error('Invalid Code Mode message');
        const data = read.data;
        if (data.kind === 'done') {
          result = data.value;
          complete = true;
          child.stdin.end();
          continue;
        }
        if (data.id !== ++calls || calls > bounds.maxCalls)
          throw new Error('Invalid Code Mode call sequence or call limit exceeded');
        signal.throwIfAborted();
        let response: { value: unknown } | { error: string };
        try {
          const value = await request.invoke(data.name, data.args, signal);
          response = { value: value === undefined ? null : value };
        } catch (error) {
          if (!(error instanceof CodeModeToolError)) throw error;
          response = { error: 'Tool execution failed' };
        }
        signal.throwIfAborted();
        let reply: string;
        try {
          reply = JSON.stringify({ id: data.id, ...response }) + '\n';
        } catch {
          throw new Error('Code Mode tool completed but did not return a JSON value');
        }
        bytes += Buffer.byteLength(reply);
        if (bytes > bounds.maxBytes) throw new Error('Code Mode byte limit exceeded');
        child.stdin.write(reply);
      }
    }
    const code = await closed;
    if (code === 78)
      throw new Error(
        'Code Mode requires a Node image with stripTypeScriptTypes (Node 22.13 or newer)'
      );
    if (code !== 0 || !complete || buffer)
      throw new Error('Code Mode program failed or did not return a result');
    return result;
  } finally {
    child.stdin.destroy();
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

/** Run one TypeScript function body in a new, offline Docker container. No native fallback. */
export async function runCodeMode(request: CodeModeRequest): Promise<unknown> {
  const bounds = limits.parse(request.limits ?? {});
  if (
    typeof request.code !== 'string' ||
    !request.code.trim() ||
    Buffer.byteLength(request.code) > MAX_SOURCE_BYTES
  ) {
    throw new Error('Code Mode needs a nonempty program of at most 64 KiB');
  }
  request.signal?.throwIfAborted();
  const name = 'cogitator-code-' + randomUUID();
  const stop = new AbortController();
  const signal = request.signal ? AbortSignal.any([request.signal, stop.signal]) : stop.signal;
  const timer = setTimeout(() => stop.abort(new Error('Code Mode timed out')), bounds.timeoutMs);
  let created = false;
  let completed = false;
  try {
    await docker(
      'docker',
      [
        'create',
        '--pull=never',
        '--rm',
        '--label',
        'cogitator.code-mode=true',
        '--name',
        name,
        '-i',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--user=65534:65534',
        '--memory=128m',
        '--memory-swap=128m',
        '--cpus=1',
        '--pids-limit=32',
        '--log-driver=none',
        '--entrypoint=node',
        bounds.image,
        '--disable-warning=ExperimentalWarning',
        '--input-type=module',
        '-e',
        guest,
      ],
      { timeout: Math.min(bounds.timeoutMs, 10000), maxBuffer: 8192, signal }
    );
    created = true;
    signal.throwIfAborted();
    const output = await Promise.race([
      exchange(name, request, bounds, signal),
      new Promise<never>((_, reject) =>
        signal.addEventListener(
          'abort',
          () =>
            reject(signal.reason instanceof Error ? signal.reason : new Error('Code Mode aborted')),
          { once: true }
        )
      ),
    ]);
    completed = true;
    return output;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    const interrupted = signal.aborted;
    stop.abort();
    const remove = async () => {
      try {
        await docker('docker', ['rm', '-f', name], { timeout: 10000, maxBuffer: 8192 });
      } catch {
        try {
          const { stdout } = await docker(
            'docker',
            ['ps', '-aq', '--filter', 'name=^/' + name + '$'],
            { timeout: 5000, maxBuffer: 8192 }
          );
          if (!stdout.trim()) return;
          await docker('docker', ['rm', '-f', name], { timeout: 10000, maxBuffer: 8192 });
        } catch {
          process.emitWarning('Could not confirm removal of Code Mode container ' + name);
        }
      }
    };
    if (!completed) await remove();
    if (!created && interrupted) setTimeout(() => void remove(), 1000).unref();
  }
}
