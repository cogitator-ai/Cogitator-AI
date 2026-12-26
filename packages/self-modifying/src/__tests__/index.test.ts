import { it, expect } from 'vitest';
import * as selfModifying from '../index';

it('publishes the agent, its parts and their defaults', () => {
  expect(Object.keys(selfModifying)).toEqual(
    expect.arrayContaining([
      'SelfModifyingAgent',
      'GapAnalyzer',
      'ToolGenerator',
      'ToolValidator',
      'ToolSandbox',
      'InMemoryGeneratedToolStore',
      'MetaReasoner',
      'ObservationCollector',
      'StrategySelector',
      'CapabilityAnalyzer',
      'EvolutionStrategy',
      'ParameterOptimizer',
      'ModificationValidator',
      'RollbackManager',
      'InMemoryCheckpointStore',
      'SelfModifyingEventEmitter',
      'DEFAULT_SANDBOX_CONFIG',
      'DEFAULT_META_REASONING_CONFIG',
      'DEFAULT_MODE_PROFILES',
      'DEFAULT_SAFETY_CONSTRAINTS',
      'DEFAULT_CAPABILITY_CONSTRAINTS',
      'DEFAULT_RESOURCE_CONSTRAINTS',
      'buildGapAnalysisPrompt',
      'buildToolGenerationPrompt',
      'buildMetaAssessmentPrompt',
      'buildTaskProfilePrompt',
    ])
  );
});
