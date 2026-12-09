/**
 * @purpose Unit tests for the unified 17-tool registry, MCP ToolSchema validation,
 *          UnknownToolError handling, and ADK FunctionTool/add_transaction hook parity.
 *
 * @primitive Tool Registry Test Suite
 *
 * @sideEffects None (pure in-memory schema, registry, and hook assertions).
 */

import assert from 'node:assert/strict';
import { ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Context } from '@google/adk';
import {
    TOOL_REGISTRY,
    getToolDefinition,
    getMcpToolDefinitions,
    executeRegisteredTool,
    UnknownToolError
} from '../tools/registry.js';
import { createCopilotTools } from '../agent/tools.js';

const EXPECTED_TOOL_NAMES = [
    'get_categories',
    'create_category',
    'get_accounts',
    'get_usage',
    'add_transaction',
    'get_spending_summary',
    'compare_spending_periods',
    'get_balance_sheet_summary',
    'get_debt_summary',
    'get_contacts',
    'create_contact',
    'get_debts',
    'record_debt',
    'get_transactions',
    'update_transaction',
    'delete_transaction',
    'record_debt_payment'
] as const;

/**
 * @purpose Recursively checks whether a JSON schema object contains forbidden keys ($schema or additionalProperties).
 */
function findForbiddenSchemaKeys(node: unknown, path = 'root'): string[] {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) {
        return node.flatMap((item, idx) => findForbiddenSchemaKeys(item, `${path}[${idx}]`));
    }
    const obj = node as Record<string, unknown>;
    const hits: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
        if (k === '$schema' || k === 'additionalProperties') {
            hits.push(`${path}.${k}`);
        }
        hits.push(...findForbiddenSchemaKeys(v, `${path}.${k}`));
    }
    return hits;
}

/**
 * @purpose Executes the unit test suite verifying 17-tool registry parity, MCP ToolSchema, and ADK hooks.
 */
async function runToolRegistryTests(): Promise<void> {
    console.log('===============================================================');
    console.log('🧪 UNIT TESTS: Unified 17-Tool Registry & Schema Parity');
    console.log('===============================================================\n');

    // 1. 17 unique tools matching expected matrix
    assert.equal(TOOL_REGISTRY.length, 17, `Expected 17 tools, got ${TOOL_REGISTRY.length}`);
    const names = TOOL_REGISTRY.map(t => t.name);
    assert.equal(new Set(names).size, 17, 'Duplicate tool names found in TOOL_REGISTRY');
    for (const expectedName of EXPECTED_TOOL_NAMES) {
        assert.ok(getToolDefinition(expectedName), `Missing tool in registry: ${expectedName}`);
    }
    console.log('✅ 1. 17 unique tools verified');

    // 2. MCP ToolSchema.safeParse() & sanitized JSON Schema (no $schema / additionalProperties)
    const mcpDefs = getMcpToolDefinitions();
    assert.equal(mcpDefs.length, 17, 'Expected 17 MCP tool definitions');
    for (const def of mcpDefs) {
        const parsed = ToolSchema.safeParse(def);
        assert.equal(parsed.success, true, `ToolSchema.safeParse failed for ${def.name}: ${!parsed.success ? parsed.error.message : ''}`);
        const forbidden = findForbiddenSchemaKeys(def.inputSchema, def.name);
        assert.deepEqual(forbidden, [], `Forbidden JSON Schema keys found for ${def.name}: ${forbidden.join(', ')}`);
        assert.equal(def.inputSchema.type, 'object', `${def.name} inputSchema.type must be 'object'`);
        assert.equal(typeof def.inputSchema.properties, 'object', `${def.name} inputSchema.properties must be object`);
    }
    console.log('✅ 2. All 17 MCP ToolSchema validations passed without $schema/additionalProperties');

    // 3. Previously drifted optional properties are present
    const createCategoryDef = mcpDefs.find(d => d.name === 'create_category');
    assert.ok(createCategoryDef && 'parentCategoryId' in createCategoryDef.inputSchema.properties, 'create_category must expose parentCategoryId');
    const recordDebtDef = mcpDefs.find(d => d.name === 'record_debt');
    assert.ok(recordDebtDef && 'confirmed' in recordDebtDef.inputSchema.properties, 'record_debt must expose confirmed');
    console.log('✅ 3. create_category.parentCategoryId & record_debt.confirmed verified');

    // 4. UnknownToolError on unknown tool
    await assert.rejects(
        () => executeRegisteredTool('nonexistent_tool', 'test-user', {}),
        (err: unknown) => err instanceof UnknownToolError && err.toolName === 'nonexistent_tool'
    );
    console.log('✅ 4. UnknownToolError thrown for unknown tool');

    // 5. ADK FunctionTools parity (17 tools with _getDeclaration())
    const adkTools = createCopilotTools('test-user-001', 25000);
    assert.equal(adkTools.length, 17, `Expected 17 ADK FunctionTools, got ${adkTools.length}`);
    for (const tool of adkTools) {
        const decl = tool._getDeclaration();
        assert.ok(decl && decl.name, `Missing declaration for tool ${tool.name}`);
        assert.equal(decl.name, tool.name);
    }
    console.log('✅ 5. 17 ADK FunctionTools with valid _getDeclaration() verified');

    // 6. add_transaction ADK hook sets/clears pending_high_value_transaction & sets last_created_transaction_id
    const addTxDef = getToolDefinition('add_transaction');
    assert.ok(addTxDef?.adkExecuteHook, 'add_transaction must define adkExecuteHook');

    const stateStore = new Map<string, unknown>();
    const mockToolContext = {
        state: {
            get: (k: string) => stateStore.get(k),
            set: (k: string, v: unknown) => {
                stateStore.set(k, v);
            }
        }
    } as unknown as Context;

    await addTxDef.adkExecuteHook({
        userId: 'test-user-001',
        args: { type: 'expense', amount: 30000, date: '2026-12-09', category: 'Food & Dining', confirmed: false },
        toolContext: mockToolContext,
        policyCapPhp: 25000,
        executeDefault: async () => ({ success: true, transactionId: 'tx-high-001' })
    });

    const pending = stateStore.get('pending_high_value_transaction') as Record<string, unknown> | undefined;
    assert.ok(pending && pending.amount === 30000, 'Expected pending_high_value_transaction to be set when unconfirmed >= policyCapPhp');
    assert.equal(stateStore.get('last_created_transaction_id'), 'tx-high-001');

    await addTxDef.adkExecuteHook({
        userId: 'test-user-001',
        args: { type: 'expense', amount: 30000, date: '2026-12-09', category: 'Food & Dining', confirmed: true },
        toolContext: mockToolContext,
        policyCapPhp: 25000,
        executeDefault: async () => ({ success: true, transactionId: 'tx-high-002' })
    });

    assert.equal(stateStore.get('pending_high_value_transaction'), undefined, 'Expected pending_high_value_transaction to be cleared on confirmed: true');
    assert.equal(stateStore.get('last_created_transaction_id'), 'tx-high-002');
    console.log('✅ 6. add_transaction adkExecuteHook state transitions verified');

    // 7. createCopilotTools() FunctionTool.runAsync() forwards policyCapPhp & toolContext to adkExecuteHook
    const stubbedCalls: Array<{ userId: string; args: unknown }> = [];
    const customRegistry = TOOL_REGISTRY.map(def =>
        def.name === 'add_transaction'
            ? {
                ...def,
                handler: async (uid: string, args: unknown) => {
                    stubbedCalls.push({ userId: uid, args });
                    return { success: true, transactionId: `tx-stub-${stubbedCalls.length}` };
                }
            }
            : def
    );
    const wiredTools = createCopilotTools('fallback-uid', 12345, customRegistry);
    const wiredAddTx = wiredTools.find(t => t.name === 'add_transaction');
    assert.ok(wiredAddTx, 'createCopilotTools must include add_transaction');

    const wiredState = new Map<string, unknown>([['userId', 'ctx-uid-777']]);
    const wiredContext = {
        state: {
            get: (k: string) => wiredState.get(k),
            set: (k: string, v: unknown) => {
                wiredState.set(k, v);
            }
        }
    } as unknown as Context;

    await wiredAddTx.runAsync({
        args: { type: 'expense', amount: 15000, date: '2026-12-09', category: 'Food & Dining', confirmed: false },
        toolContext: wiredContext
    });
    assert.equal(stubbedCalls[0]?.userId, 'ctx-uid-777', 'createCopilotTools must forward toolContext.state userId');
    assert.ok(
        (wiredState.get('pending_high_value_transaction') as Record<string, unknown> | undefined)?.amount === 15000,
        'createCopilotTools must forward custom policyCapPhp (12345) into add_transaction adkExecuteHook'
    );
    assert.equal(wiredState.get('last_created_transaction_id'), 'tx-stub-1');

    await wiredAddTx.runAsync({
        args: { type: 'expense', amount: 15000, date: '2026-12-09', category: 'Food & Dining', confirmed: true },
        toolContext: wiredContext
    });
    assert.equal(wiredState.get('pending_high_value_transaction'), undefined);
    assert.equal(wiredState.get('last_created_transaction_id'), 'tx-stub-2');
    console.log('✅ 7. createCopilotTools() FunctionTool.runAsync() -> adkExecuteHook wiring verified');

    console.log('\n🎉 ALL TOOL REGISTRY TESTS PASSED!');
}

runToolRegistryTests().catch(err => {
    console.error('❌ Tool registry test failed:', err);
    process.exit(1);
});
