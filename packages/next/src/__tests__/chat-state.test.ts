import { describe, expect, it } from 'vitest';
import { chatReducer, createInitialState, type ChatAction } from '../client/use-chat-state.js';

const reduce = (actions: ChatAction[]) => actions.reduce(chatReducer, createInitialState());

describe('chatReducer', () => {
  it('leaves loading to the requests still open when one fails', () => {
    const error = new Error('fail');
    expect(
      reduce([{ type: 'START_LOADING' }, { type: 'SET_ERROR', payload: error }])
    ).toMatchObject({ error, isLoading: true });
  });

  it('moves what the assistant streamed into one message and starts over', () => {
    const call = { id: 'c1', name: 'search', arguments: {} };
    const state = reduce([
      { type: 'START_ASSISTANT_MESSAGE', payload: 'm1' },
      { type: 'APPEND_REASONING', payload: 'Think' },
      { type: 'APPEND_REASONING', payload: 'ing' },
      { type: 'APPEND_CONTENT', payload: 'Ans' },
      { type: 'APPEND_CONTENT', payload: 'wer' },
      { type: 'ADD_TOOL_CALL', payload: call },
      { type: 'FINISH_ASSISTANT_MESSAGE' },
    ]);
    expect(state.messages).toEqual([
      expect.objectContaining({
        id: 'm1',
        role: 'assistant',
        content: 'Answer',
        reasoning: 'Thinking',
        toolCalls: [call],
      }),
    ]);
    expect(state).toMatchObject({
      currentMessageId: null,
      currentContent: '',
      currentReasoning: '',
    });
  });

  it('adds no message when none was started', () => {
    expect(reduce([{ type: 'FINISH_ASSISTANT_MESSAGE' }])).toEqual(createInitialState());
  });
});
