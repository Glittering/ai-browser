import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MCP_TOOLS } from '../src/main/mcp_tools.js';
import validation from '../src/shared/mcp_tool_validation.cjs';

const tool = (name) => MCP_TOOLS.find((entry) => entry.name === name);

describe('MCP tool schema preflight', () => {
  it('accepts every declared browse_network operation without duplicating its enum', () => {
    const schema = tool('browse_network').inputSchema.properties.operation;
    for (const operation of schema.enum) {
      expect(validation.validateToolArguments(tool('browse_network'), { operation }))
        .toMatchObject({ valid: true, issues: [] });
    }
  });

  it('rejects missing and unknown browse_network operations', () => {
    const definition = tool('browse_network');
    const missing = validation.validateToolArguments(definition, {});
    const unknown = validation.validateToolArguments(definition, { operation: 'purge-all' });

    expect(missing.valid).toBe(false);
    expect(missing.issues).toContainEqual({
      path: 'arguments.operation',
      code: 'required',
      expected: 'present',
    });
    expect(unknown.valid).toBe(false);
    expect(unknown.issues).toContainEqual({
      path: 'arguments.operation',
      code: 'enum',
      expected: ['list', 'get', 'clear', 'configure'],
    });
  });

  it('validates nested object and array types using the tool schema', () => {
    const definition = tool('browse_network');
    expect(validation.validateToolArguments(definition, {
      operation: 'list',
      filters: { method: ['GET'], status_min: 500 },
    }).valid).toBe(true);

    const invalid = validation.validateToolArguments(definition, {
      operation: 'list',
      filters: { method: 'GET', status_min: '500' },
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.issues.map((issue) => issue.path)).toContain('arguments.filters.method');
    expect(invalid.issues.map((issue) => issue.path)).toContain('arguments.filters.status_min');
  });

  it('checks other tool required and enum fields from their schema', () => {
    expect(validation.validateToolArguments(tool('browse_navigate'), {}).valid).toBe(false);
    expect(validation.validateToolArguments(tool('browse_wait'), {
      condition: 'maybe_visible',
    }).valid).toBe(false);
    expect(validation.validateToolArguments(tool('browse_wait'), {
      condition: 'text_contains',
    }).valid).toBe(true);
  });

  it('runs MCP preflight before entering tool dispatch', () => {
    const source = readFileSync(resolve('src/main/mcp_server.js'), 'utf8');
    const handler = source.indexOf('server.setRequestHandler(CallToolRequestSchema');
    const preflight = source.indexOf('validateToolArguments', handler);
    const dispatch = source.indexOf('switch (name)', handler);
    expect(handler).toBeGreaterThanOrEqual(0);
    expect(preflight).toBeGreaterThan(handler);
    expect(dispatch).toBeGreaterThan(preflight);
    expect(source.slice(handler, dispatch)).not.toContain('wsClient.call');
  });
});
