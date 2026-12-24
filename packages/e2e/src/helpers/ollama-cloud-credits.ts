const OLLAMA_CLOUD_URL = 'https://ollama.com';
const PROBE_TIMEOUT_MS = 30_000;

interface CreditsProbe {
  env: NodeJS.ProcessEnv;
  baseUrl?: string;
  warn?: (message: string) => void;
}

function printWarning(message: string): void {
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log(`::warning title=Ollama Cloud e2e skipped::${message}`);
  } else {
    console.warn(message);
  }
}

/**
 * Takes OLLAMA_API_KEY out of `env` when Ollama Cloud answers a one-token chat with 402, so the
 * suites that need the key skip themselves instead of failing on an account without credits.
 * Every other answer keeps the key: a revoked key, a removed model or an outage must still fail
 * the tests. Returns whether the key was dropped.
 */
export async function dropOllamaCloudKeyWithoutCredits({
  env,
  baseUrl = OLLAMA_CLOUD_URL,
  warn = printWarning,
}: CreditsProbe): Promise<boolean> {
  const apiKey = env.OLLAMA_API_KEY;
  if (!apiKey) return false;

  let status: number;
  try {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: env.OLLAMA_CLOUD_MODEL ?? 'gpt-oss:20b',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
        options: { num_predict: 1 },
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    status = res.status;
    await res.body?.cancel();
  } catch {
    return false;
  }
  if (status !== 402) return false;

  delete env.OLLAMA_API_KEY;
  warn(
    'Skipping the Ollama Cloud e2e: the account behind OLLAMA_API_KEY is out of credits (402). ' +
      'Tool calling, reasoning and tool generation on a large model are not checked in this run.'
  );
  return true;
}

/** Vitest global setup: runs once, before the workers copy the environment. */
export default async function setup(): Promise<void> {
  await dropOllamaCloudKeyWithoutCredits({ env: process.env });
}
