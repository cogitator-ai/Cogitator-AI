import type { CapabilityGap, GeneratedTool, ToolValidationResult } from '@cogitator-ai/types';
import { Script } from 'node:vm';
import { extractJson } from '../utils';

export const TOOL_GENERATION_SYSTEM_PROMPT = `You generate JavaScript tools. Respond with ONLY a JSON object, no other text.

Rules:
- Plain JavaScript only, no TypeScript
- No require/import/eval/process/fetch
- Must have an async function called "execute"
- Always propagate errors with throw, never silently swallow them

Example response:
{"name":"add","description":"Add two numbers","implementation":"async function execute(params) { if (typeof params.a !== 'number' || typeof params.b !== 'number') { throw new Error('Parameters a and b must be numbers'); } return params.a + params.b; }","parameters":{"type":"object","properties":{"a":{"type":"number"},"b":{"type":"number"}},"required":["a","b"]},"reasoning":"Simple addition"}`;

const TOOL_NAME_REGEX = /^[a-z_][a-z0-9_]*$/;

function sanitizeForPrompt(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function sanitizeToolName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^[0-9]/, '_$&')
    .slice(0, 64);
  return TOOL_NAME_REGEX.test(cleaned) ? cleaned : `generated_tool_${Date.now()}`;
}

export function buildGapAnalysisPrompt(
  userIntent: string,
  availableTools: Array<{ name: string; description: string }>,
  failedAttempts?: string[],
  agentInstructions?: string
): string {
  const toolList = availableTools.length
    ? availableTools.map((t) => `- ${t.name}: ${t.description}`).join('\n')
    : '(none)';

  const instructionsSection = agentInstructions?.trim()
    ? `\nAGENT INSTRUCTIONS (the agent must follow these, so a capability they require a tool for is a gap when no tool provides it, even if the model could answer on its own):\n${agentInstructions.trim()}\n`
    : '';

  const failureContext = failedAttempts?.length
    ? `\n\nPrevious failed attempts:\n${failedAttempts.map((f) => `- ${f}`).join('\n')}`
    : '';

  return `Analyze the following user intent and determine if any capabilities are missing from the available tools.

USER INTENT:
${userIntent}
${instructionsSection}
AVAILABLE TOOLS (each one works as described, including tools generated earlier; a capability a listed tool already provides is not a gap, whatever the tool is called):
${toolList}
${failureContext}

Respond with a JSON object:
{
  "hasGap": boolean,
  "gaps": [
    {
      "id": "unique_gap_id",
      "description": "What capability is missing",
      "requiredCapability": "Specific capability needed",
      "suggestedToolName": "proposed_tool_name",
      "complexity": "simple" | "moderate" | "complex",
      "confidence": 0.0-1.0,
      "reasoning": "Why this gap exists"
    }
  ],
  "canProceed": boolean,
  "alternativeApproach": "If gaps exist but can still proceed, explain how"
}`;
}

export function buildToolGenerationPrompt(
  gap: CapabilityGap,
  existingTools: Array<{ name: string; description: string }>,
  constraints?: {
    maxLines?: number;
    allowedModules?: string[];
    securityLevel?: 'strict' | 'moderate' | 'permissive';
    parameters?: Record<string, unknown>;
  }
): string {
  const toolName = sanitizeToolName(gap.suggestedToolName);
  const task = sanitizeForPrompt(gap.description);
  const capability = sanitizeForPrompt(gap.requiredCapability);

  const existingToolsSection =
    existingTools.length > 0
      ? `\nEXISTING TOOLS (avoid duplication, consider composing with these):\n${existingTools.map((t) => `- ${t.name}: ${t.description}`).join('\n')}\n`
      : '';

  const constraintsSection: string[] = [];
  if (constraints?.maxLines) {
    constraintsSection.push(`- Maximum ${constraints.maxLines} lines of code`);
  }
  if (constraints?.securityLevel) {
    constraintsSection.push(`- Security level: ${constraints.securityLevel}`);
  }
  if (constraints?.allowedModules && constraints.allowedModules.length > 0) {
    constraintsSection.push(
      `- Only these modules may be referenced: ${constraints.allowedModules.join(', ')}`
    );
  }
  if (constraints?.securityLevel === 'strict') {
    constraintsSection.push(
      '- No eval, Function constructor, process, global, globalThis, fetch, setTimeout, setInterval',
      '- No bracket notation access to global objects',
      '- No prototype chain manipulation'
    );
  }

  const constraintsText =
    constraintsSection.length > 0 ? `\nCONSTRAINTS:\n${constraintsSection.join('\n')}\n` : '';

  const parametersJson = constraints?.parameters
    ? JSON.stringify(constraints.parameters)
    : '{"type":"object","properties":{/* DEFINE PARAMS */},"required":[/* REQUIRED PARAMS */]}';
  const parametersText = constraints?.parameters
    ? `\nThe tool MUST accept exactly this parameters JSON Schema: ${parametersJson}\n`
    : '';

  return `Create a tool named "${toolName}".
Task: ${task}
Formula/Logic: ${capability}
${existingToolsSection}${constraintsText}${parametersText}
"description" tells an agent what the tool does: one sentence naming its input and its output, not the task above.
"examples" lists 2 or 3 realistic valid inputs the tool must accept without throwing.

Respond with ONLY this JSON (no other text):
{"name":"${toolName}","description":"WHAT THE TOOL DOES","implementation":"async function execute(params) { /* YOUR CODE HERE - throw on invalid input */ }","parameters":${parametersJson},"examples":[{"input":{/* VALID PARAMS */}}],"reasoning":"explanation"}`;
}

export function buildToolValidationPrompt(
  tool: GeneratedTool,
  testCases: Array<{ input: unknown; expectedBehavior: string }>
): string {
  return `Validate the following generated tool for correctness, safety, and edge cases.

TOOL:
Name: ${tool.name}
Description: ${tool.description}

IMPLEMENTATION:
\`\`\`javascript
${tool.implementation}
\`\`\`

PARAMETERS:
${JSON.stringify(tool.parameters, null, 2)}

TEST CASES TO CONSIDER:
${testCases.map((tc, i) => `${i + 1}. Input: ${JSON.stringify(tc.input)} - Expected: ${tc.expectedBehavior}`).join('\n')}

Analyze and respond with:
{
  "isValid": boolean,
  "securityIssues": ["list of security concerns"],
  "logicIssues": ["list of logic/correctness issues"],
  "edgeCases": ["unhandled edge cases"],
  "suggestions": ["improvement suggestions"],
  "testResults": [
    { "testCase": 1, "wouldPass": boolean, "reason": "explanation" }
  ],
  "overallScore": 0.0-1.0,
  "recommendation": "approve" | "revise" | "reject"
}`;
}

export function buildToolImprovementPrompt(
  tool: GeneratedTool,
  validationResult: ToolValidationResult,
  iteration: number
): string {
  const issues = [
    ...validationResult.securityIssues.map((i) => `[SECURITY] ${i}`),
    ...validationResult.logicIssues.map((i) => `[LOGIC] ${i}`),
    ...validationResult.edgeCases.map((i) => `[EDGE CASE] ${i}`),
  ];

  return `Improve the following tool based on validation feedback.

ITERATION: ${iteration}

CURRENT TOOL:
Name: ${tool.name}
Description: ${tool.description}

CURRENT IMPLEMENTATION:
\`\`\`javascript
${tool.implementation}
\`\`\`

ISSUES TO FIX:
${issues.map((i, idx) => `${idx + 1}. ${i}`).join('\n')}

SUGGESTIONS:
${validationResult.suggestions.map((s, idx) => `${idx + 1}. ${s}`).join('\n')}

Generate an improved implementation that addresses ALL issues.
IMPORTANT: Use plain JavaScript only (NO TypeScript, NO type annotations). The execute function signature must be: async function execute(params) { ... }
Respond with the same JSON format as before:
{
  "name": "${tool.name}",
  "description": "What the tool does, its input and its output",
  "implementation": "async function execute(params) { ... }",
  "parameters": { ... },
  "examples": [{ "input": { ... } }],
  "reasoning": "What was changed and why"
}`;
}

export function parseGapAnalysisResponse(response: string): {
  hasGap: boolean;
  gaps: CapabilityGap[];
  canProceed: boolean;
  alternativeApproach?: string;
} {
  const json = extractJson(response);
  if (!json) {
    return { hasGap: false, gaps: [], canProceed: true };
  }

  try {
    const parsed = JSON.parse(json);
    return {
      hasGap: isTrue(parsed.hasGap),
      gaps: Array.isArray(parsed.gaps)
        ? parsed.gaps.map((g: Record<string, unknown>, idx: number) => ({
            id: String(g.id || `gap_${idx}`),
            description: String(g.description || ''),
            requiredCapability: String(g.requiredCapability || ''),
            suggestedToolName: sanitizeToolName(
              String(g.suggestedToolName || `generated_tool_${idx}`)
            ),
            complexity: (['simple', 'moderate', 'complex'].includes(String(g.complexity))
              ? g.complexity
              : 'moderate') as 'simple' | 'moderate' | 'complex',
            confidence:
              typeof g.confidence === 'number' && Number.isFinite(g.confidence)
                ? Math.min(1, Math.max(0, g.confidence))
                : 0.5,
            reasoning: String(g.reasoning || ''),
          }))
        : [],
      canProceed: isTrue(parsed.canProceed),
      alternativeApproach: parsed.alternativeApproach
        ? String(parsed.alternativeApproach)
        : undefined,
    };
  } catch {
    return { hasGap: false, gaps: [], canProceed: true };
  }
}

export function parseToolGenerationResponse(response: string): GeneratedTool | null {
  const json = extractJson(response);
  if (json) {
    try {
      const parsed = JSON.parse(json);
      if (parsed.name && parsed.implementation) {
        return buildToolFromParsed(parsed);
      }
    } catch {}
  }

  const fnHeader = /(?:async\s+)?function\s+execute\s*\([^()]*\)\s*\{/.exec(response);
  const impl = fnHeader && functionAt(response, fnHeader.index, fnHeader[0].length);
  if (impl) {
    const nameRegex = /["']?name["']?\s*[:=]\s*["']([^"']+)["']/;
    const nameMatch = nameRegex.exec(response);
    return buildToolFromParsed({
      name: nameMatch?.[1] ?? 'generated_tool',
      description: '',
      implementation: impl,
      parameters: { type: 'object', properties: {} },
    });
  }

  return null;
}

/** Models write a yes or no as a boolean or as the word for it, `"false"` is not a yes */
function isTrue(value: unknown): boolean {
  return typeof value === 'string' ? value.trim().toLowerCase() === 'true' : Boolean(value);
}

/**
 * The function that starts at `start`: up to the first closing brace that makes it compile, since
 * a brace may also be part of a string or a regular expression. Code that never compiles is
 * returned up to the last brace, for the validator to say what is wrong with it.
 */
function functionAt(text: string, start: number, headerLength: number): string | null {
  const bodyStart = start + headerLength;
  for (let end = text.indexOf('}', bodyStart); end !== -1; end = text.indexOf('}', end + 1)) {
    const candidate = text.slice(start, end + 1);
    if (compiles(candidate)) return candidate;
  }
  const last = text.lastIndexOf('}');
  return last >= bodyStart ? text.slice(start, last + 1) : null;
}

function normalizeParameters(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { type: 'object', properties: {} };
  }

  const schema = value as Record<string, unknown>;
  const properties =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter(
        (key): key is string => typeof key === 'string' && Object.hasOwn(properties, key)
      )
    : [];

  const normalized: Record<string, unknown> = { ...schema, type: 'object', properties };
  if (required.length > 0) {
    normalized.required = required;
  } else {
    delete normalized.required;
  }
  return normalized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Example inputs from a generation response, as `{ input }` entries. Bare input objects are accepted. */
function parseExamples(value: unknown): Array<{ input: Record<string, unknown> }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!isPlainObject(entry)) return [];
    if ('input' in entry) return isPlainObject(entry.input) ? [{ input: entry.input }] : [];
    return [{ input: entry }];
  });
}

function compiles(code: string): boolean {
  try {
    new Script(`(async function () {\n${code}\n})`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Some models escape the code twice, so it arrives on one line with literal `\n` and `\"`
 * sequences that do not compile. Such code is unescaped once, and kept as is when that does not
 * make it compile.
 */
function repairEscapedImplementation(code: string): string {
  if (code.includes('\n') || !/\\[nrt"]/.test(code) || compiles(code)) return code;
  try {
    const unescaped: unknown = JSON.parse(`"${code}"`);
    return typeof unescaped === 'string' && compiles(unescaped) ? unescaped : code;
  } catch {
    return code;
  }
}

function buildToolFromParsed(parsed: Record<string, unknown>): GeneratedTool {
  const examples = parseExamples(parsed.examples);
  const metadata: Record<string, unknown> = {};
  if (parsed.reasoning) metadata.reasoning = String(parsed.reasoning);
  if (examples.length > 0) metadata.examples = examples;

  return {
    id: `gen_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name: sanitizeToolName(String(parsed.name)),
    description: typeof parsed.description === 'string' ? parsed.description.trim() : '',
    implementation: repairEscapedImplementation(String(parsed.implementation)),
    parameters: normalizeParameters(parsed.parameters),
    createdAt: new Date(),
    version: 1,
    status: 'pending_validation',
    metadata,
  };
}

/** A reviewer's verdict on a generated tool. */
export interface ToolReview extends ToolValidationResult {
  /** What the reviewer wants done with the tool, when it said so */
  recommendation?: 'approve' | 'revise' | 'reject';
}

const RECOMMENDATIONS = new Set(['approve', 'revise', 'reject']);

export function parseValidationResponse(response: string): ToolReview | null {
  const json = extractJson(response);
  if (!json) {
    return null;
  }

  try {
    const parsed = JSON.parse(json);
    const recommendation = String(parsed.recommendation ?? '')
      .trim()
      .toLowerCase();

    return {
      isValid: isTrue(parsed.isValid),
      securityIssues: Array.isArray(parsed.securityIssues) ? parsed.securityIssues.map(String) : [],
      logicIssues: Array.isArray(parsed.logicIssues) ? parsed.logicIssues.map(String) : [],
      edgeCases: Array.isArray(parsed.edgeCases) ? parsed.edgeCases.map(String) : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions.map(String) : [],
      testResults: Array.isArray(parsed.testResults)
        ? parsed.testResults.map((tr: Record<string, unknown>) => ({
            input: tr.input,
            output: tr.output,
            passed: isTrue(tr.wouldPass ?? tr.passed),
            error: tr.error ? String(tr.error) : undefined,
          }))
        : [],
      overallScore: typeof parsed.overallScore === 'number' ? parsed.overallScore : 0,
      ...(RECOMMENDATIONS.has(recommendation) && {
        recommendation: recommendation as ToolReview['recommendation'],
      }),
    };
  } catch {
    return null;
  }
}
