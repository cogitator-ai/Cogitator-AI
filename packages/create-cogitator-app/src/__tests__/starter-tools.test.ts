import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import ts from 'typescript';
import { CALCULATOR_TS, FETCH_URL_TS } from '../kit/features/starter-tools.js';

interface CalculatorModule {
  evaluate: (expression: string) => number;
  calculator: { description: string };
}

interface FetchUrlModule {
  isPrivateAddress: (address: string) => boolean;
}

/**
 * A generated file compiled and loaded as a project would run it,
 * with `tool()` of @cogitator-ai/core reduced to returning its definition.
 */
function load<T>(source: string): T {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const requireReal = createRequire(import.meta.url);
  const module = { exports: {} as Record<string, unknown> };
  const requireModule = (specifier: string): unknown =>
    specifier === '@cogitator-ai/core'
      ? { tool: (definition: unknown) => definition }
      : requireReal(specifier);
  compileFunction(outputText, ['module', 'exports', 'require'])(
    module,
    module.exports,
    requireModule
  );
  return module.exports as unknown as T;
}

describe('generated calculator', () => {
  const { evaluate, calculator } = load<CalculatorModule>(CALCULATOR_TS);

  it('evaluates arithmetic with the usual precedence', () => {
    expect(evaluate('1 + 2 * 3')).toBe(7);
    expect(evaluate('2 ^ 3 ^ 2')).toBe(512);
    expect(evaluate('17.5 / 100 * 2480')).toBe(434);
  });

  it('keeps % the remainder of a division', () => {
    expect(evaluate('10 % 3')).toBe(1);
    expect(evaluate('10 % -3')).toBe(1);
    expect(evaluate('max(1, 5, 3) % (1 + 1)')).toBe(1);
  });

  it('tells a model that wrote a percentage how to write it', () => {
    expect(() => evaluate('17.5% * 2480')).toThrow(
      '"%" is the remainder of a division and needs a number after it. For a percentage divide by 100: 17.5% is 17.5 / 100'
    );
    expect(() => evaluate('(20%)')).toThrow('20% is 20 / 100');
    expect(() => evaluate('20 %')).toThrow('remainder of a division');
  });

  it('says in its description what % means', () => {
    expect(calculator.description).toContain('% as the remainder of a division');
    expect(calculator.description).toContain('17.5 / 100 * 2480');
  });
});

describe('generated fetch_url', () => {
  const { isPrivateAddress } = load<FetchUrlModule>(FETCH_URL_TS);

  it.each([
    '127.0.0.1',
    '169.254.169.254',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:0:7f00:1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1',
    '2002:7f00:1::',
    '2001:0:4136:e378:8000:63bf:80ff:fffe',
    'fec0::1',
    'not an address',
  ])('does not reach %s', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '::ffff:8.8.8.8', '64:ff9b::808:808', '2001:4860:4860::8888'])(
    'reaches %s',
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    }
  );
});
