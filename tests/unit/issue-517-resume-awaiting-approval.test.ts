/**
 * Regression tests for GitHub issue #517:
 * https://github.com/OpenRouterTeam/typescript-sdk/issues/517
 *
 * Resuming an `awaiting_approval` conversation with no approve/reject
 * decision must stay paused: no status flip to `in_progress`, no fresh
 * model request, and clear errors on consumption APIs.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { z } from 'zod/v4';
import { OpenRouterCore } from '../../src/core.js';
import { ModelResult, type GetResponseOptions } from '../../src/lib/model-result.js';
import { tool } from '../../src/lib/tool.js';
import type { ConversationState, ParsedToolCall, StateAccessor, Tool } from '../../src/lib/tool-types.js';
import type * as models from '../../src/models/index.js';

vi.mock('../../src/funcs/betaResponsesSend.js', () => ({
  betaResponsesSend: vi.fn(),
}));

import { betaResponsesSend } from '../../src/funcs/betaResponsesSend.js';

const mockedSend = vi.mocked(betaResponsesSend);

describe('Issue #517: resuming awaiting_approval with no decision', () => {
  const PENDING_CALL_ID = 'call_pending_1';

  const dangerousTool = tool({
    name: 'delete_file',
    inputSchema: z.object({ path: z.string() }),
    requireApproval: true,
    execute: async (params: { path: string }) => ({ deleted: params.path }),
  });

  const pendingFunctionCallItem = {
    type: 'function_call' as const,
    id: 'fc_1',
    callId: PENDING_CALL_ID,
    name: 'delete_file',
    arguments: JSON.stringify({ path: '/tmp/important-file' }),
  };

  const pendingToolCall: ParsedToolCall<Tool> = {
    id: PENDING_CALL_ID,
    name: 'delete_file',
    arguments: { path: '/tmp/important-file' },
  };

  function makeAwaitingApprovalState(): ConversationState<readonly [typeof dangerousTool]> {
    return {
      id: 'conv_issue_517',
      messages: [
        { role: 'user' as const, content: 'Please delete /tmp/important-file' },
        pendingFunctionCallItem,
      ] as unknown as models.InputsUnion,
      pendingToolCalls: [pendingToolCall],
      status: 'awaiting_approval',
      createdAt: 1000,
      updatedAt: 1000,
    };
  }

  function createRecordingStateAccessor(
    initial: ConversationState<readonly [typeof dangerousTool]>,
  ): StateAccessor<readonly [typeof dangerousTool]> & {
    saves: ConversationState<readonly [typeof dangerousTool]>[];
  } {
    let current: ConversationState<readonly [typeof dangerousTool]> | null = initial;
    const saves: ConversationState<readonly [typeof dangerousTool]>[] = [];

    return {
      saves,
      load: async () => current,
      save: async (state) => {
        current = state;
        saves.push(JSON.parse(JSON.stringify(state)));
      },
    };
  }

  function mockModelReturnsPlainMessage(): void {
    mockedSend.mockResolvedValue({
      ok: true,
      value: {
        id: 'resp_new_1',
        completedAt: Date.now(),
        createdAt: Date.now(),
        error: null,
        frequencyPenalty: null,
        incompleteDetails: null,
        instructions: null,
        model: 'test-model',
        object: 'response',
        output: [
          {
            type: 'message',
            id: 'msg_1',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Deleted (unapproved!).', annotations: [] }],
          },
        ],
        status: 'completed',
        usage: null,
      },
    } as unknown as Awaited<ReturnType<typeof betaResponsesSend>>);
  }

  beforeEach(() => {
    mockedSend.mockReset();
  });

  it('stays paused and issues no request when approve/reject are both empty', async () => {
    mockModelReturnsPlainMessage();

    const client = new OpenRouterCore({ serverURL: 'https://example.invalid' });
    const stateAccessor = createRecordingStateAccessor(makeAwaitingApprovalState());

    const result = new ModelResult<readonly [typeof dangerousTool]>({
      client,
      request: { model: 'test-model' },
      tools: [dangerousTool] as const,
      state: stateAccessor,
    } as unknown as GetResponseOptions<readonly [typeof dangerousTool]>);

    await expect(result.getText()).rejects.toThrow(/awaiting approval/i);

    expect(mockedSend).toHaveBeenCalledTimes(0);
    expect(stateAccessor.saves).toHaveLength(0);

    expect(await result.requiresApproval()).toBe(true);
    expect(await result.getPendingToolCalls()).toEqual([pendingToolCall]);
    expect((await result.getState()).status).toBe('awaiting_approval');
  });

  it('empty-array approve/reject matches omitting both fields', async () => {
    mockModelReturnsPlainMessage();

    const client = new OpenRouterCore({ serverURL: 'https://example.invalid' });
    const stateAccessor = createRecordingStateAccessor(makeAwaitingApprovalState());

    const result = new ModelResult<readonly [typeof dangerousTool]>({
      client,
      request: { model: 'test-model' },
      tools: [dangerousTool] as const,
      state: stateAccessor,
      approveToolCalls: [],
      rejectToolCalls: [],
    } as unknown as GetResponseOptions<readonly [typeof dangerousTool]>);

    await expect(result.getText()).rejects.toThrow(/awaiting approval/i);
    expect(mockedSend).toHaveBeenCalledTimes(0);
    expect(stateAccessor.saves).toHaveLength(0);
  });

  it('control: WITH an explicit decision, the tool is executed before any follow-up request', async () => {
    mockModelReturnsPlainMessage();
    const executeSpy = vi.fn(async (params: { path: string }) => ({ deleted: params.path }));
    const approvedTool = tool({
      name: 'delete_file',
      inputSchema: z.object({ path: z.string() }),
      requireApproval: true,
      execute: executeSpy,
    });

    const client = new OpenRouterCore({ serverURL: 'https://example.invalid' });
    const stateAccessor = createRecordingStateAccessor(makeAwaitingApprovalState());

    const result = new ModelResult<readonly [typeof approvedTool]>({
      client,
      request: { model: 'test-model' },
      tools: [approvedTool] as const,
      state: stateAccessor,
      approveToolCalls: [PENDING_CALL_ID],
    } as unknown as GetResponseOptions<readonly [typeof approvedTool]>);

    await result.getText();

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(executeSpy).toHaveBeenCalledWith({ path: '/tmp/important-file' }, expect.anything());

    const sawApprovalProcessed = stateAccessor.saves.some(
      (s) => (s.unsentToolResults?.length ?? 0) > 0,
    );
    expect(sawApprovalProcessed).toBe(true);
  });
});
