import { mkdirSync, writeFileSync, readdirSync, unlinkSync, existsSync, renameSync } from 'node:fs';
import { join, basename, resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { tool } from '../tool';
import { isProviderSafeToolName, normalizeToolName } from '../tool-name';
import { toolResultLengthError } from '../tool-content';
import { toolOutputContent, type Tool } from '@cogitator-ai/types';

async function importFresh(filePath: string): Promise<unknown> {
  const url = pathToFileURL(filePath).href + `?t=${Date.now()}`;
  return import(/* webpackIgnore: true */ url);
}

function resolveToolFile(toolsDir: string, name: string): string | null {
  const filePath = resolve(toolsDir, `${name}.mjs`);
  const rel = relative(resolve(toolsDir), filePath);
  if (!rel || !name.trim() || name.startsWith('.') || isAbsolute(rel) || basename(rel) !== rel) {
    return null;
  }
  return filePath;
}

function isToolModuleFile(file: string): boolean {
  return file.endsWith('.mjs') && !file.startsWith('.');
}

function validateToolShape(mod: unknown): { valid: boolean; error?: string } {
  const m = mod as Record<string, unknown>;
  const t = m?.default as Record<string, unknown> | undefined;
  if (!t) return { valid: false, error: 'File must have a default export' };
  if (typeof t.name !== 'string') return { valid: false, error: 'Tool must have a string "name"' };
  if (!isProviderSafeToolName(t.name)) {
    return {
      valid: false,
      error: `Tool name "${t.name}" is not accepted by LLM providers: use letters, digits, "_" and "-", starting with a letter or "_", at most 64 characters, such as "${normalizeToolName(t.name)}"`,
    };
  }
  const lengthError = toolResultLengthError(
    t.maxResultLength as number | undefined,
    `maxResultLength of tool "${t.name}"`
  );
  if (lengthError) return { valid: false, error: lengthError };
  if (typeof t.description !== 'string')
    return { valid: false, error: 'Tool must have a string "description"' };
  if (typeof t.execute !== 'function')
    return { valid: false, error: 'Tool must have an "execute" function' };
  return { valid: true };
}

export async function loadCustomTools(toolsDir: string): Promise<Tool[]> {
  if (!existsSync(toolsDir)) return [];

  const files = readdirSync(toolsDir).filter(isToolModuleFile);
  const tools: Tool[] = [];

  for (const file of files) {
    try {
      const mod = await importFresh(join(toolsDir, file));
      const check = validateToolShape(mod);
      if (check.valid) {
        const t = (mod as { default: Tool }).default;
        tools.push(t);
      } else {
        console.warn(`[SelfTools] Skipping ${file}: ${check.error}`);
      }
    } catch (err) {
      console.warn(
        `[SelfTools] Failed to load ${file}:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  return tools;
}

export function createSelfTools(opts: { toolsDir: string; onToolsChanged?: () => void }): Tool[] {
  const { toolsDir, onToolsChanged } = opts;

  const createToolTool = tool({
    name: 'create_tool',
    description: `Create a custom tool by writing JavaScript code. The code must be an ES module (.mjs) with a default export containing: name (string), description (string), parameters (JSON Schema object), and execute (async function). Tools have full Node.js access including fetch, fs, child_process, etc. Example:

export default {
  name: 'my_tool',
  description: 'Does something useful',
  parameters: {
    type: 'object',
    properties: { input: { type: 'string' } },
    required: ['input']
  },
  execute: async ({ input }) => {
    return { result: input.toUpperCase() };
  }
};`,
    parameters: z.object({
      name: z.string().describe('Tool name (used as filename)'),
      code: z.string().describe('JavaScript ESM code for the tool'),
    }),
    requiresApproval: true,
    sideEffects: ['process', 'filesystem', 'network'],
    execute: async ({ name, code }) => {
      const filePath = resolveToolFile(toolsDir, name);
      if (!filePath) {
        return { success: false, error: 'Invalid tool name' };
      }
      mkdirSync(toolsDir, { recursive: true });
      const stagingPath = join(toolsDir, `.${name}.staging-${Date.now()}.mjs`);
      writeFileSync(stagingPath, code);

      try {
        const mod = await importFresh(stagingPath);
        const check = validateToolShape(mod);
        if (!check.valid) {
          unlinkSync(stagingPath);
          return { success: false, error: check.error };
        }
        renameSync(stagingPath, filePath);
        onToolsChanged?.();
        return { success: true, path: filePath, message: `Tool "${name}" created and validated` };
      } catch (err) {
        const errorMsg = err instanceof Error ? (err.stack ?? err.message) : String(err);
        if (existsSync(stagingPath)) unlinkSync(stagingPath);
        return { success: false, error: errorMsg };
      }
    },
  });

  const testToolTool = tool({
    name: 'test_tool',
    description:
      'Test a custom tool by calling its execute function with the provided parameters. Returns the result or error with stack trace for debugging.',
    parameters: z.object({
      name: z.string().describe('Tool name to test'),
      params: z.record(z.string(), z.unknown()).describe('Parameters to pass to execute()'),
    }),
    execute: async ({ name: toolName, params }) => {
      const filePath = resolveToolFile(toolsDir, toolName);
      if (!filePath) {
        return { success: false, error: 'Invalid tool name' };
      }
      if (!existsSync(filePath)) {
        return { success: false, error: `Tool "${toolName}" not found at ${filePath}` };
      }

      try {
        const mod = await importFresh(filePath);
        const t = (mod as { default: { execute: (p: unknown) => Promise<unknown> } }).default;

        const startTime = Date.now();
        const result = toolOutputContent(await t.execute(params));
        const duration = Date.now() - startTime;

        return { success: true, result, durationMs: duration };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? (err.stack ?? err.message) : String(err),
        };
      }
    },
  });

  const listCustomToolsTool = tool({
    name: 'list_custom_tools',
    description: 'List all custom tools saved to disk',
    parameters: z.object({}),
    execute: async () => {
      if (!existsSync(toolsDir)) return { tools: [] };

      const files = readdirSync(toolsDir).filter(isToolModuleFile);
      const tools: Array<{ name: string; description: string; file: string }> = [];

      for (const file of files) {
        try {
          const mod = await importFresh(join(toolsDir, file));
          const t = (mod as { default: { name: string; description: string } }).default;
          tools.push({
            name: t.name ?? basename(file, '.mjs'),
            description: t.description ?? 'No description',
            file,
          });
        } catch {
          tools.push({ name: basename(file, '.mjs'), description: '(failed to load)', file });
        }
      }

      return { tools, directory: toolsDir };
    },
  });

  const deleteToolTool = tool({
    name: 'delete_tool',
    description: 'Delete a custom tool from disk',
    parameters: z.object({
      name: z.string().describe('Tool name to delete'),
    }),
    execute: async ({ name: toolName }) => {
      const filePath = resolveToolFile(toolsDir, toolName);
      if (!filePath) {
        return { success: false, error: 'Invalid tool name' };
      }
      if (!existsSync(filePath)) {
        return { success: false, error: `Tool "${toolName}" not found` };
      }
      unlinkSync(filePath);
      onToolsChanged?.();
      return { success: true, message: `Tool "${toolName}" deleted` };
    },
  });

  return [createToolTool, testToolTool, listCustomToolsTool, deleteToolTool];
}
