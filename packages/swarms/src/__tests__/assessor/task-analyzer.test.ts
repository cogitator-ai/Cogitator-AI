import { describe, it, expect } from 'vitest';
import type { TaskRequirements } from '@cogitator-ai/types';
import { TaskAnalyzer } from '../../assessor/task-analyzer';

const analyze = (task: string) => new TaskAnalyzer().analyze(task);

describe('TaskAnalyzer', () => {
  it.each<[string, Partial<TaskRequirements>]>([
    ['Say hello', { needsVision: false, needsToolCalling: false, needsLongContext: false }],
    ['Say hello', { needsReasoning: 'basic', needsSpeed: 'balanced', domains: [] }],
    ['Say hello', { costSensitivity: 'medium', complexity: 'simple' }],
    ['What is in this Screenshot?', { needsVision: true }],
    ['Imagery in poems', { needsVision: false }],
    ['Search the web for news', { needsToolCalling: true }],
    ['Do some research', { needsToolCalling: false }],
    ['Read this entire book', { needsLongContext: true }],
    ['word '.repeat(501), { needsLongContext: true }],
    ['Prove the theorem and explain it', { needsReasoning: 'advanced' }],
    ['Explain the theorem', { needsReasoning: 'moderate' }],
    ['A quick but thorough answer', { needsSpeed: 'fast' }],
    ['A thorough answer', { needsSpeed: 'slow-ok' }],
    ['Find a cheap but good way', { costSensitivity: 'high' }],
    ['Give me the best answer', { costSensitivity: 'low' }],
  ])('should read from %j %j', (task, expected) => {
    expect(analyze(task)).toMatchObject(expected);
  });

  it.each([
    ['Write a Python function to parse JSON', ['code', 'creative']],
    ['Solve this algebra equation', ['math']],
    ['Review the contract for liability', ['analysis', 'legal']],
    ['Suggest a treatment for the patient', ['medical']],
    ['Plan our budget and revenue', ['finance']],
  ])('should see in %j the domains %j', (task, domains) => {
    expect(analyze(task).domains).toEqual(domains);
  });

  it.each([
    ['Go home', 'simple'],
    ['Go home, then sleep', 'moderate'],
    ['Go home. If it rains, wait. Then go. Eat. Read. Sleep.', 'complex'],
    [`${'word '.repeat(301)} then`, 'complex'],
    ['word '.repeat(101), 'moderate'],
  ])('should call %j %s', (task, complexity) => {
    expect(analyze(task).complexity).toBe(complexity);
  });
});
