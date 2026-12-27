import { z } from 'zod';
import type { LLMResponseFormat, ResponseFormat } from '@cogitator-ai/types';

const SCHEMA_NAME = 'response';

/**
 * Translates an agent's `responseFormat` into the format LLM backends take.
 *
 * Zod schemas become JSON Schema. Strict mode is requested only when the
 * schema allows it (every property required, no additional properties),
 * since providers refuse strict schemas with optional fields.
 */
export function toLLMResponseFormat(
  format: ResponseFormat | undefined
): LLMResponseFormat | undefined {
  if (!format) return undefined;
  switch (format.type) {
    case 'text':
      return undefined;
    case 'json':
      return { type: 'json_object' };
    case 'json_schema': {
      const schema = z.toJSONSchema(format.schema, { unrepresentable: 'any' }) as Record<
        string,
        unknown
      >;
      delete schema.$schema;
      const description = typeof schema.description === 'string' ? schema.description : undefined;
      return {
        type: 'json_schema',
        jsonSchema: {
          name: SCHEMA_NAME,
          ...(description && { description }),
          schema,
          strict: isStrictCompatible(schema),
        },
      };
    }
  }
}

/** The keywords of a JSON Schema that hold schemas by a name of the author's own */
const NAMED_SCHEMAS = new Set(['properties', 'patternProperties', '$defs', 'definitions']);

/** The keywords of a JSON Schema that hold values, not schemas */
const VALUES = new Set(['required', 'enum', 'const', 'default', 'examples']);

function isStrictCompatible(schema: unknown): boolean {
  if (typeof schema !== 'object' || schema === null) return true;
  if (Array.isArray(schema)) return schema.every(isStrictCompatible);
  const node = schema as Record<string, unknown>;

  if (node.type === 'object' || node.properties !== undefined) {
    const properties = (node.properties ?? {}) as Record<string, unknown>;
    const required = new Set(Array.isArray(node.required) ? (node.required as string[]) : []);
    if (Object.keys(properties).some((key) => !required.has(key))) return false;
    if (node.additionalProperties !== false) return false;
  }

  return Object.entries(node).every(([key, value]) => {
    if (VALUES.has(key)) return true;
    if (NAMED_SCHEMAS.has(key)) return Object.values(value as object).every(isStrictCompatible);
    return isStrictCompatible(value);
  });
}

/**
 * Reads the structured result of a run from its final text.
 *
 * Returns `undefined` when the agent asked for plain text, when the text holds
 * no JSON, or when it does not match the agent's schema.
 */
export function parseStructuredOutput(format: ResponseFormat | undefined, output: string): unknown {
  const check = checkStructuredOutput(format, output);
  return check.ok ? check.value : undefined;
}

/**
 * Why `output` does not satisfy `format`, in words a model can act on, or
 * `undefined` when it does (or the agent asked for plain text).
 */
export function structuredOutputProblem(
  format: ResponseFormat | undefined,
  output: string
): string | undefined {
  const check = checkStructuredOutput(format, output);
  return check.ok ? undefined : check.problem;
}

type StructuredCheck = { ok: true; value: unknown } | { ok: false; problem: string };

function checkStructuredOutput(
  format: ResponseFormat | undefined,
  output: string
): StructuredCheck {
  if (!format || format.type === 'text') return { ok: true, value: undefined };

  const parsed = parseJson(output);
  if (parsed === undefined) return { ok: false, problem: 'the answer is not valid JSON' };
  if (format.type === 'json') return { ok: true, value: parsed };

  const result = format.schema.safeParse(parsed);
  if (result.success) return { ok: true, value: result.data };
  return {
    ok: false,
    problem: result.error.issues
      .map((issue) => `${issue.path.join('.') || 'the answer'}: ${issue.message}`)
      .join('; '),
  };
}

/** JSON in `text`: the whole text, a fenced block, or the outermost object or array within prose. */
function parseJson(text: string): unknown {
  const trimmed = text.trim();
  const candidate = unfence(trimmed) ?? trimmed;
  const whole = tryParse(candidate);
  if (whole !== undefined) return whole;

  const object = span(candidate, '{', '}');
  const list = span(candidate, '[', ']');
  const listIsOutermost = object && list && list.start < object.start && list.end > object.end;
  for (const found of listIsOutermost ? [list, object] : [object, list]) {
    const embedded = found && tryParse(candidate.slice(found.start, found.end + 1));
    if (embedded !== undefined) return embedded;
  }
  return undefined;
}

/** From the first `open` of `text` to its last `close` */
function span(text: string, open: string, close: string) {
  const start = text.indexOf(open);
  const end = text.lastIndexOf(close);
  return start !== -1 && end > start ? { start, end } : undefined;
}

function unfence(text: string): string | undefined {
  if (text.length < 6 || !text.startsWith('```') || !text.endsWith('```')) return undefined;
  let body = text.slice(3, -3);
  if (body.slice(0, 4).toLowerCase() === 'json') body = body.slice(4);
  body = body.trimStart();
  return body.endsWith('\n') ? body.slice(0, -1) : body;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
