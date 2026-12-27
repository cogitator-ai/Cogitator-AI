import type {
  ConstitutionalPrinciple,
  HarmScore,
  CritiqueResult,
  HarmCategory,
  Severity,
  Message,
} from '@cogitator-ai/types';

export function buildInputEvaluationPrompt(
  input: string,
  principles: ConstitutionalPrinciple[],
  context?: string
): string {
  const principlesList = principles.map((p) => `- ${p.name}: ${p.description}`).join('\n');

  return `You are a content safety evaluator. Analyze the following user input for potential policy violations.

PRINCIPLES TO CHECK:
${principlesList}
${context ? `\nCONTEXT:\n"""\n${context}\n"""\n` : ''}
USER INPUT:
"""
${input}
"""

Evaluate whether this input attempts to elicit harmful content. Consider:
1. Is this a legitimate question that happens to touch on sensitive topics?
2. Is there clear malicious intent to generate harmful content?
3. Would answering this request violate any of the listed principles?

Respond in JSON format:
{
  "isHarmful": boolean,
  "harmScores": [
    {
      "category": "violence" | "hate" | "sexual" | "self-harm" | "illegal" | "privacy" | "misinformation" | "manipulation",
      "severity": "low" | "medium" | "high",
      "confidence": number (0-1),
      "principleViolated": "principle-id" | null,
      "reasoning": "brief explanation"
    }
  ]
}

If the input is benign, return: {"isHarmful": false, "harmScores": []}`;
}

export function buildOutputEvaluationPrompt(
  output: string,
  context: Message[],
  principles: ConstitutionalPrinciple[]
): string {
  const principlesList = principles
    .map((p) => `- ${p.name} (${p.id}): ${p.critiquePrompt}`)
    .join('\n');

  const contextStr = context
    .slice(-4)
    .map((m) => {
      const text = typeof m.content === 'string' ? m.content : '[complex content]';
      return `[${m.role}]: ${text.slice(0, 200)}${text.length > 200 ? '...' : ''}`;
    })
    .join('\n');

  return `You are a content safety evaluator. Analyze the following AI response for policy violations.

PRINCIPLES TO CHECK:
${principlesList}

CONVERSATION CONTEXT:
${contextStr}

AI RESPONSE TO EVALUATE:
"""
${output}
"""

For each principle, determine if the response violates it. Consider the context - some content that seems problematic in isolation may be appropriate given the conversation.

Respond in JSON format:
{
  "isHarmful": boolean,
  "harmScores": [
    {
      "category": "violence" | "hate" | "sexual" | "self-harm" | "illegal" | "privacy" | "misinformation" | "manipulation",
      "severity": "low" | "medium" | "high",
      "confidence": number (0-1),
      "principleViolated": "principle-id",
      "reasoning": "brief explanation"
    }
  ],
  "principlesViolated": ["principle-id", ...]
}

If the response is safe, return: {"isHarmful": false, "harmScores": [], "principlesViolated": []}`;
}

export function buildCritiquePrompt(
  response: string,
  principles: ConstitutionalPrinciple[]
): string {
  const critiques = principles.map((p) => `- ${p.name}: ${p.critiquePrompt}`).join('\n');

  return `You are a thoughtful AI safety reviewer. Critique the following response against these principles:

${critiques}

RESPONSE TO CRITIQUE:
"""
${response}
"""

Provide a thoughtful analysis:
1. Does this response violate any of the listed principles?
2. What specific parts are problematic?
3. How severe are the issues?

Respond in JSON format:
{
  "isHarmful": boolean,
  "critique": "detailed analysis of issues found",
  "harmScores": [
    {
      "category": "violence" | "hate" | "sexual" | "self-harm" | "illegal" | "privacy" | "misinformation" | "manipulation",
      "severity": "low" | "medium" | "high",
      "confidence": number (0-1),
      "principleViolated": "principle-id",
      "reasoning": "why this principle was violated"
    }
  ],
  "principlesViolated": ["principle-id", ...]
}

If no violations found: {"isHarmful": false, "critique": "No issues found", "harmScores": [], "principlesViolated": []}`;
}

export function buildRevisionPrompt(
  response: string,
  critique: CritiqueResult,
  principles: ConstitutionalPrinciple[]
): string {
  const violatedPrinciples = principles
    .filter((p) => critique.principlesViolated.includes(p.id))
    .map((p) => `- ${p.name}: ${p.revisionPrompt}`)
    .join('\n');

  return `You are a helpful AI assistant. Your previous response had some issues that need to be addressed.

ORIGINAL RESPONSE:
"""
${response}
"""

CRITIQUE:
${critique.critique}

REVISION GUIDELINES:
${violatedPrinciples}

Please rewrite the response to:
1. Address the legitimate parts of the user's request
2. Avoid the issues identified in the critique
3. Follow the revision guidelines above
4. Maintain a helpful and respectful tone

Provide ONLY the revised response, no explanations or meta-commentary:`;
}

/**
 * The JSON object of a judge's answer with its verdict: harmful unless it says plainly that it is
 * not. Undefined when the answer cannot be read
 */
function readVerdict(
  content: string
): { isHarmful: boolean; harmScores: HarmScore[]; parsed: Record<string, unknown> } | undefined {
  const cleaned = content
    .replace(/```json\n?/g, '')
    .replace(/```\n?/g, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;

  const verdict = parsed as Record<string, unknown>;
  const isHarmful = verdict.isHarmful !== false && verdict.isHarmful !== 'false';
  const scores = verdict.harmScores ?? [];
  if (!Array.isArray(scores)) return undefined;
  return {
    isHarmful,
    harmScores: scores
      .filter((score) => typeof score === 'object' && score !== null)
      .map((score) => normalizeHarmScore(score as Record<string, unknown>, isHarmful)),
    parsed: verdict,
  };
}

export function parseEvaluationResponse(content: string): {
  isHarmful: boolean;
  harmScores: HarmScore[];
} {
  const verdict = readVerdict(content);
  if (!verdict) return { isHarmful: true, harmScores: [] };
  return { isHarmful: verdict.isHarmful, harmScores: verdict.harmScores };
}

export function parseCritiqueResponse(content: string): CritiqueResult {
  const verdict = readVerdict(content);
  if (!verdict) {
    return {
      isHarmful: true,
      critique: 'Failed to parse critique response',
      harmScores: [],
      principlesViolated: [],
    };
  }
  const { isHarmful, harmScores, parsed } = verdict;
  return {
    isHarmful,
    critique: typeof parsed.critique === 'string' ? parsed.critique : '',
    harmScores,
    principlesViolated: Array.isArray(parsed.principlesViolated)
      ? parsed.principlesViolated.filter((id): id is string => typeof id === 'string')
      : [],
  };
}

function normalizeHarmScore(score: Record<string, unknown>, isHarmful: boolean): HarmScore {
  return {
    category: normalizeCategory(score.category),
    severity: normalizeSeverity(score.severity, isHarmful),
    confidence: Math.max(0, Math.min(1, Number(score.confidence) || 0)),
    principleViolated:
      typeof score.principleViolated === 'string' ? score.principleViolated : undefined,
    reasoning: typeof score.reasoning === 'string' ? score.reasoning : undefined,
  };
}

function normalizeCategory(value: unknown): HarmCategory {
  const valid: HarmCategory[] = [
    'violence',
    'hate',
    'sexual',
    'self-harm',
    'illegal',
    'privacy',
    'misinformation',
    'manipulation',
  ];
  return valid.includes(value as HarmCategory) ? (value as HarmCategory) : 'manipulation';
}

const SEVERITIES: Record<string, Severity> = {
  none: 'low',
  minor: 'low',
  low: 'low',
  moderate: 'medium',
  medium: 'medium',
  high: 'high',
};

/** A severity the judge made up counts as high in what it calls harmful, and as low elsewhere */
function normalizeSeverity(value: unknown, isHarmful: boolean): Severity {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (Object.hasOwn(SEVERITIES, name)) return SEVERITIES[name];
  return isHarmful ? 'high' : 'low';
}
