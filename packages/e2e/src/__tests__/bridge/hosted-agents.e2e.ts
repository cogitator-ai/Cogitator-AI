import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeOllama, type FakeOllama } from '../../helpers/fake-ollama';
import { posix, until, useBridgeRig } from './rig';

const MODEL = 'qwen2.5:0.5b';
let ollama: FakeOllama | undefined;

/** A model that writes the notes with its first answer and says so with its second. */
async function writingModel(): Promise<FakeOllama> {
  ollama = await startFakeOllama(
    (messages) =>
      messages.some((message) => message.role === 'tool')
        ? { content: 'Wrote notes.txt' }
        : {
            toolCalls: [
              { name: 'write_file', arguments: { path: 'notes.txt', content: 'drafted\n' } },
            ],
          },
    [MODEL]
  );
  return ollama;
}

afterEach(async () => {
  await ollama?.close();
  ollama = undefined;
});

describe.skipIf(!posix)(
  'agents of the runtime the dispatcher hosts, on the real command line',
  () => {
    const rig = useBridgeRig();

    it('does a job in its folder on the model named, and the answer of the model is the report', async () => {
      rig.repository();
      const fake = await writingModel();
      const served = await rig.serve(
        ['--agent', `qwen=ollama/${MODEL}`],
        rig.env({
          COGITATOR_OLLAMA_BASE_URL: fake.url,
        })
      );
      expect(rig.run(['status']).stdout).toContain('Adapters: claude-code, codex, qwen, recipe');

      const handed = rig.conductor([
        'delegate',
        'qwen',
        '--type',
        'docs',
        '--check',
        'test -f notes.txt',
        'Write the notes of the project into notes.txt',
      ]);
      expect(handed.status, handed.stderr).toBe(0);
      expect(handed.stdout).toMatch(/Job #1 is with qwen@\S+ \(submitted\)/);

      const mail = await until(
        () => {
          const read = rig.conductor(['inbox', '--peek']);
          return read.stdout.includes('Checks.') ? read.stdout : undefined;
        },
        'the report of the hosted agent',
        () => `${served.output()}\n${rig.run(['log']).stdout.split('\n').slice(-15).join('\n')}`
      );
      expect(mail).toContain('report from qwen@');
      expect(mail).toContain('Wrote notes.txt');
      expect(mail).toContain('Checks. Verified: the check passed.');
      expect(readFileSync(join(rig.project, 'notes.txt'), 'utf8')).toBe('drafted\n');
      expect(fake.requests[0].model).toBe(MODEL);
      expect(fake.requests[0].tools).toContain('write_file');
      expect(fake.requests[0].messages.at(-1)?.content).toContain('Write the notes of the project');
      expect(rig.run(['results']).stdout).toMatch(
        /^#1 {2}qwen@\S+ {2}docs {2}good \(its checks passed\)/
      );
      const author = /Job #1 is with (qwen@\S+)/.exec(handed.stdout)?.[1] ?? '';
      const again = rig.conductor(['delegate', author, 'Now say what you wrote']);
      expect(again.status, again.stderr).toBe(0);
      await until(
        () => rig.conductor(['inbox', '--peek', '--job', '2']).stdout.includes('report from qwen@'),
        'the report of the second job'
      );
      const later = fake.requests.at(-1)?.messages ?? [];
      expect(later.at(-1)?.content).toContain('Now say what you wrote');
      expect(
        later.some((message) => message.content.includes('Write the notes of the project'))
      ).toBe(true);
      expect(later.some((message) => message.role === 'tool')).toBe(true);
      expect(served.output()).not.toContain('!');
    });

    it('takes a job as the agent of last resort when the others ran into their limits', async () => {
      rig.repository();
      const fake = await writingModel();
      const served = await rig.serve(
        ['--agent', `qwen=ollama/${MODEL}`, '--fallback', 'qwen'],
        rig.env({
          COGITATOR_OLLAMA_BASE_URL: fake.url,
          FAKE_CODEX_TURN_FAIL: 'You\u2019ve hit your usage limit. Try again later.',
          FAKE_CLAUDE_TURN_ERROR: 'rate_limit',
          FAKE_CLAUDE_TURN_ERROR_TEXT: "You've hit your session limit · resets 3:45pm",
        })
      );
      const before = rig.conductor(['suggest']).stdout;
      expect(before).toMatch(/claude .*<- auto takes this one/);
      expect(before).toMatch(/qwen .*takes a job only when no other agent can/);

      const handed = rig.conductor(['delegate', 'codex:new', 'Write the notes into notes.txt']);
      expect(handed.status, handed.stderr).toBe(0);

      const mail = await until(
        () => {
          const read = rig.conductor(['inbox', '--peek']);
          return read.stdout.includes('report from qwen@') ? read.stdout : undefined;
        },
        'the report of the agent of last resort',
        () => `${served.output()}\n${rig.run(['log']).stdout.split('\n').slice(-20).join('\n')}`
      );
      expect(mail).toContain('Wrote notes.txt');
      expect(mail).toMatch(/ran into the limit of codex .*so the bridge handed the job to claude/);
      expect(mail).toMatch(/ran into the limit of claude .*so the bridge handed the job to qwen/);
      expect(readFileSync(join(rig.project, 'notes.txt'), 'utf8')).toBe('drafted\n');
      const limits = rig.run(['limits']).stdout;
      expect(limits).toMatch(/^claude {2}until (?:\w{3} \d{1,2} )?15:45/m);
      expect(limits).toMatch(
        /^codex {2}until (?:\w{3} \d{1,2} )?\d\d:\d\d, then the bridge tries it again/m
      );
      expect(rig.conductor(['suggest']).stdout).toMatch(/qwen .*<- auto takes this one/);
      expect(served.output()).not.toContain('!');
    });
  }
);
