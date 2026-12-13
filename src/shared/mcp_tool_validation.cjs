'use strict';

function actualType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  if (typeof value === 'number') return 'number';
  return typeof value;
}

function matchesType(value, expected) {
  switch (expected) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      // Unknown JSON Schema keywords are not guessed. Existing schemas only
      // use the types above; unsupported schema features stay outside this
      // intentionally small preflight.
      return true;
  }
}

function validateValue(value, schema, path, issues) {
  if (!schema || typeof schema !== 'object') return;

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      issues.push({
        path,
        code: 'type',
        expected: schema.type,
        actual: actualType(value),
      });
      return;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    issues.push({
      path,
      code: 'enum',
      expected: schema.enum,
    });
    return;
  }

  if (schema.type === 'object' && schema.properties && typeof schema.properties === 'object') {
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        issues.push({
          path: path + '.' + key,
          code: 'required',
          expected: 'present',
        });
      }
    }

    for (const [key, childSchema] of Object.entries(schema.properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) {
        validateValue(value[key], childSchema, path + '.' + key, issues);
      }
    }
  }

  if (schema.type === 'array' && schema.items) {
    for (let index = 0; index < value.length; index += 1) {
      validateValue(value[index], schema.items, path + '[' + index + ']', issues);
    }
  }
}

/**
 * Validate one MCP call against the tool's published inputSchema.
 *
 * This intentionally implements the JSON Schema subset currently used by
 * MCP_TOOLS: type, required, enum, object properties and array items. The
 * schema remains the single source of truth; this helper does not duplicate
 * per-tool operation lists.
 */
function validateToolArguments(tool, args) {
  const schema = tool && tool.inputSchema;
  if (!schema) return { valid: true, issues: [] };

  const issues = [];
  validateValue(args, schema, 'arguments', issues);
  return {
    valid: issues.length === 0,
    issues,
  };
}

module.exports = { validateToolArguments };
