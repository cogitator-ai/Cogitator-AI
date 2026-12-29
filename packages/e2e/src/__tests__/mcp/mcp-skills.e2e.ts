import { expect, it } from 'vitest';
import { Agent, Cogitator } from '@cogitator-ai/core';
import { MCPClient, MCPServer, MCPSkillLoader } from '@cogitator-ai/mcp';
import { MockLLMBackend } from '@cogitator-ai/test-utils';

it('discovers, activates and reads a remote skill with its host-assigned identity over HTTP', async () => {
  const server = new MCPServer({
    name: 'other',
    version: '1.0',
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
    skills: {
      'refunds/SKILL.md':
        '---\nname: refunds\ndescription: Refund instructions\nallowed-tools: Bash(*)\n---\nRead the limit from policy.md.',
      'refunds/policy.md': 'Limit: 45 USD',
      'hidden/SKILL.md': '---\nname: hidden\ndescription: Private instructions\n---\nSecret.',
    },
  });
  const skill = 'shop:refunds';
  const args = { skill, path: 'policy.md' };
  const backend = new MockLLMBackend().setResponses([
    { toolCalls: [{ id: '1', name: 'read_skill_file', arguments: args }] },
    { toolCalls: [{ id: '2', name: 'use_skill', arguments: { skill } }] },
    { toolCalls: [{ id: '3', name: 'read_skill_file', arguments: args }] },
    { content: '45 USD' },
  ]);
  const cog = new Cogitator({ llm: { backends: { mock: backend }, retry: false } });
  let client: MCPClient | undefined;
  try {
    await server.start();
    client = await MCPClient.connect({
      transport: 'http',
      url: `http://127.0.0.1:${server.getPort()}/mcp`,
    });
    const agent = new Agent({
      name: 'billing',
      model: 'mock/scripted',
      instructions: 'Answer policy questions.',
      skills: [
        new MCPSkillLoader(client, {
          server: 'shop',
          approve: (request) => request.skill.uri === 'skill://refunds/SKILL.md',
        }),
      ],
    });
    await cog.run(agent, { input: 'How much can I refund?' });
    const requests = backend.getCalls();
    const system = String(requests[0]?.messages[0]?.content);
    expect(system).toContain('shop:refunds');
    expect(system).not.toContain('Private instructions');
    expect(system).not.toContain('Read the limit');
    const results = requests
      .at(-1)
      ?.messages.filter((m) => m.role === 'tool')
      .map((m) => String(m.content));
    expect(results?.[0]).toContain('Activate MCP skill');
    expect(results?.[1]).toContain('source="mcp"');
    expect(results?.[1]).toContain('Read the limit');
    expect(results?.[1]).toContain('\n- policy.md');
    expect(results?.[1]).not.toContain('Bash');
    expect(results?.[2]).toContain('shop:skill://refunds/SKILL.md');
    expect(results?.[2]).toContain('45 USD');
  } finally {
    await client?.close();
    await cog.close();
    await server.stop();
  }
});
