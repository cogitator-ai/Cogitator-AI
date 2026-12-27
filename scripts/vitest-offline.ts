import { type LookupFunction, Socket, isIP } from 'node:net';

/**
 * Keeps unit tests on this machine: a connection that would leave it fails and says so. A test that
 * needs a server starts one on loopback, one that needs a provider or a database belongs to e2e.
 */
const connect = Socket.prototype.connect;

interface Target {
  port?: number | string;
  host?: string;
  path?: string;
  lookup?: LookupFunction;
}

function isLoopback(host: string): boolean {
  if (isIP(host) === 0) return host === 'localhost' || host.endsWith('.localhost');
  return host.startsWith('127.') || host === '::1' || host.startsWith('::ffff:127.');
}

function refusal(host: string): Error {
  return new Error(`Unit tests stay offline: refused a connection to ${host}`);
}

/** The name resolution of a test that brings its own, held to loopback, else none at all */
function guarded(host: string, own: LookupFunction | undefined): LookupFunction {
  return (name, options, done) => {
    if (!own) {
      process.nextTick(done, refusal(host), '');
      return;
    }
    own(name, options, (error, address, family) => {
      const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
      const outside = !error && addresses.some((entry) => !isLoopback(entry));
      done(outside ? refusal(host) : error, address, family);
    });
  };
}

/** `connect()` takes options, a port and a host, or a path, `net.connect()` hands them on as a list */
function targetOf(args: readonly unknown[]): Target {
  const [first, second] = args;
  if (typeof first === 'object' && first !== null) return first;
  if (typeof first === 'string' && Number.isNaN(Number(first))) return { path: first };
  return { port: first as number, ...(typeof second === 'string' && { host: second }) };
}

Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const target = targetOf(list);
  const { host, path, lookup } = target;
  if (path || !host || isLoopback(host)) return Reflect.apply(connect, this, args) as Socket;
  if (isIP(host) !== 0) {
    this.connecting = true;
    setImmediate(() => this.destroy(refusal(host)));
    return this;
  }
  const listener = list.find((entry) => typeof entry === 'function');
  return Reflect.apply(connect, this, [
    { ...target, lookup: guarded(host, lookup) },
    ...(listener ? [listener] : []),
  ]) as Socket;
};
