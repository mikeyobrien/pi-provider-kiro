import type { Tool } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { fitToolSchemas } from "../src/tool-schema.js";

const NON_CLAUDE = "amazon-ergo";
const CLAUDE = "claude-opus-4.8";

function tool(parameters: Record<string, unknown>, name = "probe"): Tool {
  return { name, description: "Probe", parameters: parameters as unknown as Tool["parameters"] };
}

function fitOne(parameters: Record<string, unknown>, modelId = NON_CLAUDE): unknown {
  return fitToolSchemas([tool(parameters)], modelId)[0].parameters;
}

describe("tool schema bounds", () => {
  describe.each([
    ["maxLength", 4_194_304],
    ["minLength", 1_000_000],
    ["maxItems", 10_000],
    ["minItems", 10_000],
  ])("%s", (keyword, limit) => {
    const over = { [keyword]: limit + 1 };
    const fitted = { [keyword]: limit };
    const shapes: Array<[string, (member: Record<string, number>) => Record<string, unknown>]> = [
      ["the schema root", (member) => ({ type: "object", ...member })],
      ["a property", (member) => ({ type: "object", properties: { a: { ...member } } })],
      [
        "items.anyOf",
        (member) => ({
          type: "object",
          properties: { a: { type: "array", items: { anyOf: [{ type: "null" }, { ...member }] } } },
        }),
      ],
      ["default", (member) => ({ type: "object", properties: { a: { type: "object", default: { ...member } } } })],
      ["an unknown keyword", (member) => ({ type: "object", "x-meta": [{ ...member }] })],
      ["$defs", (member) => ({ type: "object", $defs: { Text: { ...member } } })],
    ];

    it.each(shapes)("is clamped to the limit in %s for a non-Claude model", (_where, shape) => {
      expect(fitOne(shape(over))).toEqual(shape(fitted));
    });

    it.each(shapes)("is sent unchanged in %s for a Claude model and for auto", (_where, shape) => {
      for (const modelId of [CLAUDE, "auto"]) {
        const tools = [tool(shape(over))];
        expect(fitToolSchemas(tools, modelId)).toBe(tools);
        expect(tools[0].parameters).toEqual(shape(over));
      }
    });

    it("is left alone at the limit", () => {
      const schema = { type: "object", properties: { a: { ...fitted } } };
      expect(fitOne(schema)).toBe(schema);
    });

    it("is reported with its tool name when it sits in const or enum", () => {
      for (const literal of [{ const: { ...over } }, { enum: ["x", { nested: [{ ...over }] }] }]) {
        const schema = { type: "object", properties: { a: literal } };
        expect(() => fitToolSchemas([tool(schema, "export_doc")], NON_CLAUDE)).toThrow(
          new RegExp(`"export_doc".*${keyword} ${limit + 1}.*properties\\.a\\.(const|enum)`),
        );
        expect(fitOne(schema, CLAUDE)).toBe(schema);
      }
    });
  });

  it("does not mistake property names for keywords", () => {
    const schema = {
      type: "object",
      properties: {
        maxLength: { type: "integer", maximum: 5_000_000 },
        enum: { type: "string", maxLength: 1_000_000 },
        const: { type: "string" },
      },
    };
    expect(fitOne(schema)).toBe(schema);

    // A property called `enum` or `const` holds a schema, so its bounds are fitted, not refused.
    expect(
      fitOne({
        properties: { enum: { maxLength: 5_000_000 }, const: { maxItems: 20_000 }, maxLength: { minItems: 1e9 } },
      }),
    ).toEqual({
      properties: { enum: { maxLength: 4_194_304 }, const: { maxItems: 10_000 }, maxLength: { minItems: 10_000 } },
    });
  });

  it("leaves other keywords and string-valued members alone", () => {
    const schema = { type: "object", maxProperties: 2_000_000, "x-note": { maxLength: "5000000" }, maximum: 1e12 };
    expect(fitOne(schema)).toBe(schema);
  });

  it("does not change the caller's tools and keeps unaffected ones by reference", () => {
    const big = tool({ type: "object", properties: { a: { type: "string", maxLength: 5_000_000 } } }, "big");
    const small = tool({ type: "object", properties: {} }, "small");
    const before = structuredClone(big);

    const result = fitToolSchemas([big, small], NON_CLAUDE);

    expect(big).toEqual(before);
    expect(result[0]).toMatchObject({ name: "big", description: "Probe" });
    expect(result[0]).not.toBe(big);
    expect(result[1]).toBe(small);
  });

  it("keeps a property named __proto__", () => {
    const schema = JSON.parse('{"properties":{"__proto__":{"maxLength":5000000}}}');
    expect(JSON.stringify(fitOne(schema))).toBe('{"properties":{"__proto__":{"maxLength":4194304}}}');
  });
});
