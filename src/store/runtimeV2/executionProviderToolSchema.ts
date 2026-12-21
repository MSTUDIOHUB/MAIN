import type {
  ToolDefinition,
  ToolParameterSchema,
} from "../../lib/toolSchemas";
import type { RuntimeV2NormalizedToolCall } from "../../lib/runtime-v2";
import { normalizeToolCallForExecution } from "../../lib/toolCallNormalization";
import { isBuiltinWebSearchEngine, sanitizeWebSearchModelArguments } from "../../lib/networkRead";

function normalizedSchemaScalar(
  schema: ToolParameterSchema | undefined,
  value: unknown,
): unknown {
  if (!schema) return value;
  if (schema.anyOf?.length) {
    // Preserve values that already satisfy an advertised branch. This keeps
    // genuinely string-valued unions stable while still allowing the second
    // pass below to repair transport encodings such as `"{...}"` for an
    // object-only union emitted by some native function-calling providers.
    const direct = schema.anyOf.find((candidate) =>
      runtimeV2ToolSchemaMismatch(candidate, value, "value") === null
    );
    if (direct) return normalizedSchemaScalar(direct, value);
    for (const candidate of schema.anyOf) {
      const normalized = normalizedSchemaScalar(candidate, value);
      if (
        runtimeV2ToolSchemaMismatch(candidate, normalized, "value") === null
      ) {
        return normalized;
      }
    }
    return value;
  }
  if (
    (schema.type === "number" || schema.type === "integer") &&
    typeof value === "string"
  ) {
    const trimmed = value.trim();
    if (
      trimmed &&
      /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)
    ) {
      const parsed = Number(trimmed);
      if (
        Number.isFinite(parsed) &&
        (schema.type === "number" || Number.isInteger(parsed))
      ) {
        return parsed;
      }
    }
  }
  if (schema.type === "boolean" && typeof value === "string") {
    if (value.trim().toLowerCase() === "true") return true;
    if (value.trim().toLowerCase() === "false") return false;
  }
  if (
    schema.type === "string" &&
    (typeof value === "number" || typeof value === "boolean")
  ) {
    return String(value);
  }
  if (
    schema.type === "array" &&
    typeof value === "string"
  ) {
    const trimmed = value.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          return normalizedSchemaScalar(schema, parsed);
        }
      } catch {
        // Keep malformed transport text unchanged for the schema gate to
        // reject with the exact advertised-type failure.
      }
    }
  }
  if (
    schema.type === "array" &&
    Array.isArray(value) &&
    schema.items
  ) {
    return value.map((item) =>
      normalizedSchemaScalar(schema.items, item)
    );
  }
  if (
    schema.type === "object" &&
    typeof value === "string"
  ) {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return normalizedSchemaScalar(schema, parsed);
        }
      } catch {
        // Keep malformed transport text unchanged for the schema gate to
        // reject with the exact advertised-type failure.
      }
    }
  }
  if (
    schema.type === "object" &&
    value &&
    typeof value === "object" &&
    !Array.isArray(value)
  ) {
    const record = value as Record<string, unknown>;
    const schemaPropertyName = (inputKey: string): string | null => {
      if (schema.properties?.[inputKey]) return inputKey;
      const snakeCase = inputKey
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/[\s-]+/g, "_")
        .toLowerCase();
      return snakeCase !== inputKey && schema.properties?.[snakeCase]
        ? snakeCase
        : null;
    };
    return Object.fromEntries(
      Object.entries(record).flatMap(
        ([key, item]) => {
          const canonicalKey = schemaPropertyName(key);
          // An exact schema key always wins over a transport alias if a
          // provider emits both spellings.
          if (
            canonicalKey &&
            canonicalKey !== key &&
            Object.prototype.hasOwnProperty.call(record, canonicalKey)
          ) {
            return [];
          }
          const propertySchema = canonicalKey
            ? schema.properties?.[canonicalKey]
            : undefined;
          if (propertySchema) {
            return [[
              canonicalKey,
              normalizedSchemaScalar(propertySchema, item),
            ]];
          }
          if (schema.additionalProperties === true) {
            return [[key, item]];
          }
          if (
            schema.additionalProperties &&
            typeof schema.additionalProperties === "object"
          ) {
            return [[
              key,
              normalizedSchemaScalar(
                schema.additionalProperties,
                item,
              ),
            ]];
          }
          return [];
        },
      ),
    );
  }
  return value;
}

function schemaValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => schemaValuesEqual(item, right[index]));
  }
  if (
    !left ||
    !right ||
    typeof left !== "object" ||
    typeof right !== "object"
  ) {
    return false;
  }
  const leftEntries = Object.entries(left as Record<string, unknown>);
  const rightRecord = right as Record<string, unknown>;
  const rightKeys = Object.keys(rightRecord);
  return leftEntries.length === rightKeys.length &&
    leftEntries.every(([key, value]) =>
      Object.prototype.hasOwnProperty.call(rightRecord, key) &&
      schemaValuesEqual(value, rightRecord[key])
    );
}

function normalizeIdentityDefault(
  schema: ToolParameterSchema | undefined,
  value: unknown,
): unknown {
  if (
    !schema ||
    !Object.prototype.hasOwnProperty.call(schema, "runtimeIdentityDefault")
  ) {
    return value;
  }
  const identityDefault = normalizedSchemaScalar(
    schema,
    schema.runtimeIdentityDefault,
  );
  return schemaValuesEqual(value, identityDefault) ? undefined : value;
}

/** Normalize transport-level scalar drift through the advertised schema
 * before action identity, scheduling, authorization, and execution see it. */
export function normalizeRuntimeV2ProviderToolCalls(
  calls: readonly RuntimeV2NormalizedToolCall[],
  tools: readonly ToolDefinition[],
  workspace?: string | null,
): RuntimeV2NormalizedToolCall[] {
  const schemas = new Map(
    tools.map((tool) => [
      tool.function.name,
      {
        ...tool.function.parameters,
        required: new Set(tool.function.parameters.required),
      },
    ]),
  );
  return calls.map((call) => {
    const schema = schemas.get(call.name);
    if (!schema) return call;
    const rawArguments = call.name === "web_search"
      ? sanitizeWebSearchModelArguments(call.arguments)
      : call.arguments;
    const canonicalArguments = normalizeToolCallForExecution(
      call.name,
      rawArguments,
      workspace,
      schema,
    );
    const normalizedArguments = Object.fromEntries(
      Object.entries(canonicalArguments).flatMap(([key, value]) => {
        const propertySchema = schema.properties[key];
        // Keep unexpected arguments on closed schemas for the normal
        // validator. Removing them can change the requested scope.
        if (!propertySchema) return schema.additionalProperties === false ? [[key, value]] : [];
        const normalizedValue = normalizedSchemaScalar(propertySchema, value);
        const identityValue = schema.required.has(key)
          ? normalizedValue
          : normalizeIdentityDefault(propertySchema, normalizedValue);
        return identityValue === undefined ? [] : [[key, identityValue]];
      }),
    );
    if (call.name === "web_search" && isBuiltinWebSearchEngine(rawArguments.provider)) {
      normalizedArguments.provider = rawArguments.provider;
    }
    return {
      ...call,
      arguments: normalizedArguments,
    };
  });
}

function runtimeV2ToolSchemaMismatch(
  schema: ToolParameterSchema,
  value: unknown,
  path: string,
): { readonly fieldPath: string; readonly reason: string } | null {
  const issue = (description: string, fieldPath = path) => ({ fieldPath, reason: `${fieldPath} ${description}` });
  if (schema.anyOf?.length) {
    const accepted = schema.anyOf.some((candidate) =>
      runtimeV2ToolSchemaMismatch(candidate, value, path) === null
    );
    if (!accepted) return issue("does not match any advertised shape");
  }
  if (
    schema.not &&
    runtimeV2ToolSchemaMismatch(schema.not, value, path) === null
  ) {
    return issue("matches a forbidden advertised shape");
  }
  if (schema.enum?.length) {
    if (typeof value !== "string" || !schema.enum.includes(value)) {
      return issue(`must be one of ${JSON.stringify(schema.enum)}`);
    }
  }
  if (!schema.type) return null;
  if (schema.type === "null") {
    return value === null ? null : issue("must be null");
  }
  if (schema.type === "string") {
    return typeof value === "string" ? null : issue("must be a string");
  }
  if (schema.type === "number") {
    return typeof value === "number" && Number.isFinite(value)
      ? null
      : issue("must be a finite number");
  }
  if (schema.type === "integer") {
    return typeof value === "number" && Number.isInteger(value)
      ? null
      : issue("must be an integer");
  }
  if (schema.type === "boolean") {
    return typeof value === "boolean" ? null : issue("must be a boolean");
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return issue("must be an array");
    if (value.length < Math.max(0, Number(schema.minItems) || 0)) {
      return issue(`must contain at least ${schema.minItems} item(s)`);
    }
    if (schema.items) {
      for (let index = 0; index < value.length; index += 1) {
        const mismatch = runtimeV2ToolSchemaMismatch(
          schema.items,
          value[index],
          `${path}[${index}]`,
        );
        if (mismatch) return mismatch;
      }
    }
    return null;
  }
  if (schema.type !== "object") return issue("has an unsupported type");
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return issue("must be an object");
  }
  const record = value as Record<string, unknown>;
  const properties = schema.properties || {};
  for (const required of schema.required || []) {
    if (!Object.prototype.hasOwnProperty.call(record, required)) {
      return issue("is required", `${path}.${required}`);
    }
  }
  for (const [key, item] of Object.entries(record)) {
    const property = properties[key];
    if (property) {
      const mismatch = runtimeV2ToolSchemaMismatch(
        property,
        item,
        `${path}.${key}`,
      );
      if (mismatch) return mismatch;
      continue;
    }
    if (schema.additionalProperties === true) continue;
    if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === "object"
    ) {
      const mismatch = runtimeV2ToolSchemaMismatch(
        schema.additionalProperties,
        item,
        `${path}.${key}`,
      );
      if (mismatch) return mismatch;
      continue;
    }
    return issue("is not advertised", `${path}.${key}`);
  }
  return null;
}

/** Native function-calling transports are not trusted to enforce the JSON
 * schema they were given. Validate their normalized arguments exactly before
 * scheduling so enum-locked paths and commands remain authorization facts,
 * not advisory prompt text. */
export function runtimeV2ProviderToolArgumentViolation(
  calls: readonly RuntimeV2NormalizedToolCall[],
  tools: readonly ToolDefinition[],
): {
  readonly call: RuntimeV2NormalizedToolCall;
  readonly fieldPath: string;
  readonly reason: string;
} | null {
  const definitions = new Map(
    tools.map((tool) => [tool.function.name, tool] as const),
  );
  for (const call of calls) {
    const definition = definitions.get(call.name);
    if (!definition) continue;
    const issue = runtimeV2ToolSchemaMismatch(
      definition.function.parameters,
      call.arguments,
      "arguments",
    );
    if (issue) return { call, ...issue };
  }
  return null;
}

/** Summarizes required top-level and item fields for a tool so rejected calls self-correct in one turn. */
export function formatRuntimeV2ToolSchemaHint(
  toolName: string,
  tools: readonly ToolDefinition[],
): string {
  const definition = tools.find((tool) => tool.function.name === toolName);
  if (!definition) return "";
  const params = definition.function.parameters;
  const required = params.required || [];
  const itemHints = Object.entries(params.properties || {}).flatMap(([name, schema]) => {
    const itemsRequired = schema.type === "array" ? schema.items?.required : undefined;
    return itemsRequired?.length ? [`${name}[] items require ${JSON.stringify(itemsRequired)}`] : [];
  });
  if (!required.length && !itemHints.length) return "";
  return [
    required.length ? `Required fields for ${toolName}: ${JSON.stringify(required)}` : "",
    ...itemHints,
  ].filter(Boolean).join("; ") + ".";
}

export function buildRuntimeV2TextEnvelopeCatalog(
  tools: readonly ToolDefinition[],
): string {
  const compactSchema = (
    schema: ToolParameterSchema,
  ): Record<string, unknown> => ({
    ...(schema.type ? { type: schema.type } : {}),
    ...(schema.enum ? { enum: [...schema.enum] } : {}),
    ...(schema.required ? { required: [...schema.required] } : {}),
    ...(typeof schema.minItems === "number"
      ? { minItems: schema.minItems }
      : {}),
    ...(schema.properties
      ? {
          properties: Object.fromEntries(
            Object.entries(schema.properties).map(([name, property]) => [
              name,
              compactSchema(property),
            ]),
          ),
        }
      : {}),
    ...(schema.items ? { items: compactSchema(schema.items) } : {}),
    ...(schema.anyOf
      ? { anyOf: schema.anyOf.map(compactSchema) }
      : {}),
    ...(schema.not ? { not: compactSchema(schema.not) } : {}),
    ...(typeof schema.additionalProperties === "boolean"
      ? { additionalProperties: schema.additionalProperties }
      : schema.additionalProperties
        ? { additionalProperties: compactSchema(schema.additionalProperties) }
        : {}),
  });
  const entries = tools.map((definition) => ({
    name: definition.function.name,
    ...compactSchema(definition.function.parameters),
  }));
  return [
    "[runtime-v2 allowed tool catalog]",
    JSON.stringify(entries),
  ].join("\n").slice(0, 12_000);
}
