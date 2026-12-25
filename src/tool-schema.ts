// Fits tool parameter schemas to the bounds the Kiro runtime enforces per model family.

import type { Tool } from "@earendil-works/pi-ai";

/**
 * Largest value Kiro accepts for each keyword on a model outside the Claude
 * family. One tool over a bound fails the whole request with
 * `400 TOOL_SCHEMA_INVALID`. Kiro checks every object member with one of these
 * names and a number value, not only schema positions. It documents no bounds
 * and has raised `maxLength` before; its error states the current one.
 */
const NON_CLAUDE_BOUNDS: ReadonlyMap<string, number> = new Map([
  ["maxLength", 4_194_304],
  ["minLength", 1_000_000],
  ["maxItems", 10_000],
  ["minItems", 10_000],
]);

/** Keywords whose value maps caller-chosen names to schemas, so its keys are not keywords. */
const NAME_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);

/** Keywords that hold the exact values a call must send. Clamping one would make the model send a wrong value. */
const LITERAL_KEYWORDS = new Set(["const", "enum"]);

/** `schema`: keys are keywords. `names`: keys are property names. `data`: keys mean nothing here. `literal`: data that must not change. */
type Position = "schema" | "names" | "data" | "literal";

/** Catalog rows carry no schema bounds, so the model family decides. Claude models and the `auto` router accept larger values. */
function enforcesBounds(kiroModelId: string): boolean {
  const id = kiroModelId.toLowerCase();
  return id !== "auto" && !id.startsWith("claude");
}

function childPosition(position: Position, key: string): Position {
  if (position === "names") return "schema";
  if (position !== "schema") return position;
  if (LITERAL_KEYWORDS.has(key)) return "literal";
  if (NAME_MAP_KEYWORDS.has(key)) return "names";
  return key === "default" || key === "examples" ? "data" : "schema";
}

/** Copy-on-write: returns `node` itself when nothing in it is over a bound. */
function fitNode(node: unknown, position: Position, path: string, toolName: string): unknown {
  if (typeof node !== "object" || node === null) return node;

  if (Array.isArray(node)) {
    const items = node.map((item, index) => fitNode(item, position, `${path}[${index}]`, toolName));
    return items.some((item, index) => item !== node[index]) ? items : node;
  }

  let changed = false;
  const entries = Object.entries(node).map(([key, value]): [string, unknown] => {
    const at = path ? `${path}.${key}` : key;
    const limit = NON_CLAUDE_BOUNDS.get(key);
    if (limit !== undefined && typeof value === "number" && value > limit) {
      if (position === "literal") {
        throw new Error(
          `Tool "${toolName}" cannot be sent to this Kiro model: its schema has ${key} ${value} at ${at}, ` +
            `above Kiro's limit of ${limit}, inside a fixed value that cannot be lowered. ` +
            "Disable the tool or use a Claude model.",
        );
      }
      changed = true;
      return [key, limit];
    }
    const fitted = fitNode(value, childPosition(position, key), at, toolName);
    if (fitted !== value) changed = true;
    return [key, fitted];
  });
  return changed ? Object.fromEntries(entries) : node;
}

/**
 * The tools as `kiroModelId` may receive them, with each over-limit bound
 * clamped to Kiro's limit. The caller's tools are never modified.
 */
export function fitToolSchemas(tools: Tool[], kiroModelId: string): Tool[] {
  if (!enforcesBounds(kiroModelId)) return tools;
  return tools.map((tool) => {
    const parameters = fitNode(tool.parameters, "schema", "", tool.name) as Tool["parameters"];
    return parameters === tool.parameters ? tool : { ...tool, parameters };
  });
}
