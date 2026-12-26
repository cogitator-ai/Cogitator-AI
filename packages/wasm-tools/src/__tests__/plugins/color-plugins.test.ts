import { describe, it, expect } from 'vitest';
import { runPlugin } from '../helpers/run-plugin';

interface ConvertOutput {
  hex?: string;
  rgb?: { r: number; g: number; b: number; a: number };
  hsl?: { h: number; s: number; l: number; a: number };
  error?: string;
}

interface ContrastOutput {
  ratio?: number;
  normalText?: { aa: boolean; aaa: boolean };
  largeText?: { aa: boolean; aaa: boolean };
  error?: string;
}

const convert = (color: string) =>
  runPlugin<ConvertOutput>('color', 'color', { operation: 'convert', color });
const contrast = (input: Record<string, unknown>) =>
  runPlugin<ContrastOutput>('color', 'color', { operation: 'contrast', ...input });

describe('color plugin: convert', () => {
  it.each<[string, string, [number, number, number, number], [number, number, number, number]]>([
    ['#0f0', '#00ff00', [0, 255, 0, 1], [120, 100, 50, 1]],
    ['#0f0c', '#00ff00cc', [0, 255, 0, 0.8], [120, 100, 50, 0.8]],
    ['#0000FF', '#0000ff', [0, 0, 255, 1], [240, 100, 50, 1]],
    ['#ff000080', '#ff000080', [255, 0, 0, 0.5], [0, 100, 50, 0.5]],
    ['rgb(255, 255, 0)', '#ffff00', [255, 255, 0, 1], [60, 100, 50, 1]],
    ['rgba(255, 0, 255, 0.5)', '#ff00ff80', [255, 0, 255, 0.5], [300, 100, 50, 0.5]],
    ['rgb(255 0 0 / 0.5)', '#ff000080', [255, 0, 0, 0.5], [0, 100, 50, 0.5]],
    ['hsl(90, 100%, 40%)', '#66cc00', [102, 204, 0, 1], [90, 100, 40, 1]],
    ['hsl(180, 100%, 50%)', '#00ffff', [0, 255, 255, 1], [180, 100, 50, 1]],
    ['hsla(120, 100%, 50%, 0.25)', '#00ff0040', [0, 255, 0, 0.25], [120, 100, 50, 0.25]],
    ['hsl(240deg 100% 50% / 50%)', '#0000ff80', [0, 0, 255, 0.5], [240, 100, 50, 0.5]],
  ])('reads %s', (color, hex, [r, g, b, a], [h, s, l, hslAlpha]) => {
    const res = convert(color);
    expect(res.code).toBe(0);
    expect(res.output).toMatchObject({ hex, rgb: { r, g, b, a }, hsl: { h, s, l, a: hslAlpha } });
  });

  it('gives every alpha of a hex color back', () => {
    for (let alpha = 0; alpha < 255; alpha++) {
      const color = `#00ff00${alpha.toString(16).padStart(2, '0')}`;
      expect(convert(color).output.hex).toBe(color);
    }
    expect(convert('#00ff0088').output.rgb?.a).toBe(0.533);
  });

  it('comes back to the same color through rgb() and hsl()', () => {
    for (const color of [
      '#ff0000',
      '#ffff00',
      '#ffffff',
      '#000000',
      '#808080',
      '#00ffff',
      '#ff00ff',
      '#123456',
      '#abcdef',
      '#ff000080',
    ]) {
      const { hex, rgb, hsl } = convert(color).output;
      expect(hex).toBe(color);
      expect(convert(`rgba(${rgb!.r}, ${rgb!.g}, ${rgb!.b}, ${rgb!.a})`).output.hex).toBe(color);
      expect(convert(`hsla(${hsl!.h}, ${hsl!.s}%, ${hsl!.l}%, ${hsl!.a})`).output.hex).toBe(color);
    }
  });

  it.each([
    ['#ggg', /hex/i],
    ['#1', /hex/i],
    ['#12', /hex/i],
    ['#12345', /hex/i],
    ['#1234567', /hex/i],
    ['#123456789', /hex/i],
    ['rgb(300, 0, 0)', /between 0 and 255/i],
    ['rgb(-1, 0, 0)', /between 0 and 255/i],
    ['rgba(0, 0, 0, 1.5)', /alpha/i],
    ['rgba(0, 0, 0, -0.2)', /alpha/i],
    ['hsl(400, 100%, 50%)', /hue/i],
    ['hsl(0, 150%, 50%)', /saturation/i],
    ['hsl(0, 50%, -10%)', /lightness/i],
    ['not-a-color', /unsupported/i],
    ['   ', /empty/i],
  ])('refuses %j', (color, message) => {
    const res = convert(color);
    expect(res.code).toBe(1);
    expect(res.output.error).toMatch(message);
  });
});

describe('color plugin: contrast', () => {
  it.each([
    ['black on white', '#000000', '#ffffff', 21, [true, true], [true, true]],
    ['other color formats', 'rgb(0, 0, 0)', 'hsl(0, 0%, 100%)', 21, [true, true], [true, true]],
    ['a color on itself', '#ffffff', '#ffffff', 1, [false, false], [false, false]],
    ['just over 7 for AAA', '#595959', '#ffffff', 7, [true, true], [true, true]],
    ['just over 4.5 for AA', '#767676', '#ffffff', 4.54, [true, false], [true, true]],
    ['4.496, rounded to 4.5', '#6363f8', '#ffffff', 4.5, [false, false], [true, false]],
    ['red, for large text only', '#ff0000', '#ffffff', 4, [false, false], [true, false]],
  ])('rates %s in either order', (_name, color, color2, ratio, normal, large) => {
    const expected = {
      ratio,
      normalText: { aa: normal[0], aaa: normal[1] },
      largeText: { aa: large[0], aaa: large[1] },
    };
    expect(contrast({ color, color2 })).toMatchObject({ code: 0, output: expected });
    expect(contrast({ color: color2, color2: color }).output).toEqual(expected);
  });

  it.each([
    ['a missing second color', { color: '#000000' }, /two colors/i],
    ['foreground and background', { foreground: '#000', background: '#fff' }, /two colors/i],
    ['color1', { color1: '#000', color2: '#fff' }, /two colors/i],
    ['a color it cannot read', { color: '#ggg', color2: '#ffffff' }, /hex/i],
  ])('refuses %s', (_name, input, message) => {
    const res = contrast(input);
    expect(res.code).toBe(1);
    expect(res.output.error).toMatch(message);
  });
});
