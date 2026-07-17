/**
 * Regression tests for GitHub issue #520:
 * https://github.com/OpenRouterTeam/typescript-sdk/issues/520
 *
 * Function-form `requireApproval` predicates must see schema-normalized
 * arguments (defaults/coercions applied), matching what the executor runs
 * with — not the raw JSON.parse model output.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { toolRequiresApproval } from '../../src/lib/conversation-state.js';
import { validateToolInput } from '../../src/lib/tool-executor.js';
import { tool } from '../../src/lib/tool.js';
import type { ParsedToolCall } from '../../src/lib/tool-types.js';

describe('Issue #520: approval predicate sees schema-normalized arguments', () => {
  const dangerousTool = tool({
    name: 'delete_file',
    inputSchema: z.object({
      path: z.string(),
      destructive: z.boolean().default(true),
    }),
    requireApproval: (params) => params.destructive === true,
    execute: async (params) => ({ deleted: params.path, destructive: params.destructive }),
  });

  // Model emits a tool call with `destructive` omitted.
  const rawModelArguments = JSON.parse('{"path":"/tmp/foo"}') as Record<string, unknown>;

  const toolCall: ParsedToolCall<typeof dangerousTool> = {
    id: 'call_1',
    name: 'delete_file',
    arguments: rawModelArguments as never,
  };

  it('raw persisted arguments still omit the defaulted field (unchanged storage)', () => {
    expect((toolCall.arguments as Record<string, unknown>)['destructive']).toBeUndefined();
  });

  it('toolRequiresApproval applies schema defaults before the predicate', async () => {
    const requiresApproval = await toolRequiresApproval(toolCall, [dangerousTool], {
      numberOfTurns: 1,
    });

    expect(requiresApproval).toBe(true);
  });

  it('predicate view matches executor view for the same raw arguments', async () => {
    const validated = validateToolInput(dangerousTool.function.inputSchema, toolCall.arguments);
    expect(validated).toEqual({ path: '/tmp/foo', destructive: true });

    const requiresApproval = await toolRequiresApproval(toolCall, [dangerousTool], {
      numberOfTurns: 1,
    });
    expect(requiresApproval).toBe(true);
    expect(validated.destructive).toBe(true);
  });

  it('control: when the field IS provided, predicate and executor still agree', async () => {
    const explicitToolCall: ParsedToolCall<typeof dangerousTool> = {
      id: 'call_2',
      name: 'delete_file',
      arguments: JSON.parse('{"path":"/tmp/bar","destructive":true}') as never,
    };

    const requiresApproval = await toolRequiresApproval(explicitToolCall, [dangerousTool], {
      numberOfTurns: 1,
    });

    expect(requiresApproval).toBe(true);

    const validated = validateToolInput(
      dangerousTool.function.inputSchema,
      explicitToolCall.arguments,
    );
    expect(validated.destructive).toBe(true);
  });

  it('invalid args fall open to raw (predicate still runs; execute will fail later)', async () => {
    const seen: unknown[] = [];
    const strictTool = tool({
      name: 'strict_delete',
      inputSchema: z.object({
        path: z.string(),
        destructive: z.boolean(),
      }),
      requireApproval: (params) => {
        seen.push(params);
        return (params as { destructive?: boolean }).destructive === true;
      },
      execute: async () => ({ ok: true }),
    });

    const invalidCall: ParsedToolCall<typeof strictTool> = {
      id: 'call_bad',
      name: 'strict_delete',
      // Missing required `destructive` with no default — safeParse fails.
      arguments: { path: '/tmp/x' } as never,
    };

    const requiresApproval = await toolRequiresApproval(invalidCall, [strictTool], {
      numberOfTurns: 1,
    });

    expect(seen[0]).toEqual({ path: '/tmp/x' });
    expect(requiresApproval).toBe(false);
  });
});
