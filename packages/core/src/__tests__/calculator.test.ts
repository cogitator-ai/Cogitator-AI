import { describe, it, expect } from 'vitest';
import { calculator } from '../tools/calculator';
import { createToolContext } from './helpers/tool-context';

const evaluate = (expression: string) => calculator.execute({ expression }, createToolContext());

describe('calculator', () => {
  it.each([
    ['-5 + 3', -2],
    ['--5', 5],
    ['.5 * 3.', 1.5],
    ['10 - 4 - 3', 3],
    ['20 / 4 * 5', 25],
    ['2 + 3 * 2^2', 14],
    ['((2 + 3) * (4 - 1))', 15],
    ['2^2^3', 256],
    ['2^-1', 0.5],
    ['-2^2', -4],
    ['(-2)^2', 4],
    ['2^-2^2', 0.0625],
    ['3 * -2', -6],
    ['sqrt(9 + 16) * 2', 10],
    ['abs(-5)', 5],
    ['round(2.5)', 3],
    ['floor(3.9)', 3],
    ['ceil(3.1)', 4],
  ])('%s = %d', async (expression, result) => {
    expect(await evaluate(expression)).toEqual({ result, expression });
  });

  it.each([
    ['2 * pi', 6.283185],
    ['e', 2.718282],
    ['e + 1', 3.718282],
    ['sin(pi / 6)', 0.5],
    ['cos(pi / 3)', 0.5],
    ['tan(pi / 4)', 1],
    ['log(e^2)', 2],
  ])('%s is about %d', async (expression, result) => {
    expect(await evaluate(expression)).toEqual({ result: expect.closeTo(result, 5), expression });
  });

  it.each([
    ['2 + x', 'Unknown character: x'],
    ['process.exit()', 'Unknown character: p'],
    ['1 / 0', 'Result is not a finite number'],
    ['sqrt(-1)', 'Result is not a finite number'],
    ['1..2 + 3', 'Invalid number: 1..2'],
    ['10 20', 'Unexpected token: {"type":"number","value":20}'],
    ['1 + .', 'Invalid number: .'],
    ['sqrt)', "Expected '(' after function sqrt"],
    ['sqrt', "Expected '(' after function sqrt"],
    ['sqrt(16(', "Expected ')' after function argument"],
    ['(1 + 2(', "Expected ')'"],
    ['2)', 'Unexpected token: {"type":"paren","value":")"}'],
    [')', 'Unexpected token: {"type":"paren","value":")"}'],
    ['2 +', 'Unexpected end of expression'],
  ])('%j is an error', async (expression, error) => {
    expect(await evaluate(expression)).toEqual({ error, expression });
  });
});
