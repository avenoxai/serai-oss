import { z } from "zod";

export type RawStdioToolResponse = { content: Array<{ text: string }> };

export async function loadRawStdioHandlers<const Name extends string>(
  register: () => void,
  names: readonly Name[]
) {
  const context = await import("../../src/server-context.js");
  register();
  const handlers = Object.fromEntries(names.map((name) => {
    const handler = context.toolLoader.getEntry(name)?.handler;
    if (!handler) throw new Error(`tool ${name} is not registered`);
    const schema = z.object(context.toolLoader.getEntry(name)!.inputSchema as z.ZodRawShape);
    return [name, async (input: Record<string, unknown>) => handler(schema.parse(input))];
  })) as Record<Name, (input: Record<string, unknown>) => Promise<RawStdioToolResponse>>;
  return { context, handlers };
}
