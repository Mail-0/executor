import { describe, expect, it } from "@effect/vitest";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

import type { SandboxToolInvoker } from "@executor-js/codemode-core";
import { makeQuickJsExecutor } from "./index";

class UnknownToolError extends Data.TaggedError("UnknownToolError")<{
  readonly path: string;
}> {}

const makeTestInvoker = (
  handlers: Record<string, (args: unknown) => unknown>,
): SandboxToolInvoker => ({
  invoke: ({ path, args }) => {
    const handler = handlers[path];
    if (!handler) {
      return Effect.fail(new UnknownToolError({ path }));
    }
    return Effect.try({
      try: () => handler(args),
      catch: (error) => error,
    });
  },
});

const executor = makeQuickJsExecutor({ timeoutMs: 5_000 });

describe("quickjs executor", () => {
  it.effect("provides btoa and atob with Web semantics", () =>
    Effect.gen(function* () {
      const result = yield* executor.execute(
        `
        let wide = null;
        try { btoa("\\u2713"); } catch (error) { wide = error.name; }
        let malformed = null;
        try { atob("abcde"); } catch (error) { malformed = error.name; }
        return {
          encoded: btoa("hello"),
          latin1: btoa("\\u00e9"),
          decoded: atob("aGVs bG8="),
          unpadded: atob("aGVsbG8"),
          wide,
          malformed,
        };
        `,
        makeTestInvoker({}),
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toEqual({
        encoded: "aGVsbG8=",
        latin1: "6Q==",
        decoded: "hello",
        unpadded: "hello",
        wide: "InvalidCharacterError",
        malformed: "InvalidCharacterError",
      });
    }),
  );

  it.effect("encodes a UTF-8 mail message as base64url like Node", () => {
    const message =
      "To: someone@example.com\r\nSubject: Caf\u00e9 \ud83d\udc4b\r\n\r\nSmart \u201cquotes\u201d and \u00e9mojis \ud83c\udf89";
    return Effect.gen(function* () {
      const result = yield* executor.execute(
        `
        const message = ${JSON.stringify(message)};
        const bytes = new TextEncoder().encode(message);
        const raw = btoa(String.fromCharCode(...bytes)).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
        const back = new TextDecoder().decode(Uint8Array.from(atob(raw.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
        return { raw, bytes: Array.from(bytes), roundTrip: back === message };
        `,
        makeTestInvoker({}),
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toEqual({
        raw: Buffer.from(message, "utf8").toString("base64url"),
        bytes: Array.from(Buffer.from(message, "utf8")),
        roundTrip: true,
      });
    });
  });

  it.effect("decodes UTF-8 split across streamed chunks and encodes into a buffer", () =>
    Effect.gen(function* () {
      const result = yield* executor.execute(
        `
        const bytes = new TextEncoder().encode("\\ufeffa\\u00e9\\ud83d\\udc4b");
        const decoder = new TextDecoder("utf-8", { fatal: true });
        const streamed = Array.from(bytes, (_, index) => decoder.decode(bytes.subarray(index, index + 1), { stream: true })).join("") + decoder.decode();
        const again = decoder.decode(bytes);
        const target = new Uint8Array(4);
        const into = new TextEncoder().encodeInto("a\\u00e9\\ud83d\\udc4b", target);
        return { streamed, again, into, target: Array.from(target) };
        `,
        makeTestInvoker({}),
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toEqual({
        streamed: "a\u00e9\ud83d\udc4b",
        again: "a\u00e9\ud83d\udc4b",
        into: { read: 2, written: 3 },
        target: [0x61, 0xc3, 0xa9, 0],
      });
    }),
  );

  it.effect("decodes malformed UTF-8 with replacement characters unless fatal", () =>
    Effect.gen(function* () {
      const result = yield* executor.execute(
        `
        const bytes = new Uint8Array([0x61, 0xff, 0xe2, 0x82, 0x62, 0xf0, 0x9f, 0x98, 0x80]);
        let fatal = null;
        try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch (error) { fatal = error.name; }
        return { text: new TextDecoder().decode(bytes), fatal };
        `,
        makeTestInvoker({}),
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toEqual({
        text: new TextDecoder().decode(
          new Uint8Array([0x61, 0xff, 0xe2, 0x82, 0x62, 0xf0, 0x9f, 0x98, 0x80]),
        ),
        fatal: "TypeError",
      });
    }),
  );

  it.effect("runs plain code", () =>
    Effect.gen(function* () {
      const result = yield* executor.execute(`return 1 + 2`, makeTestInvoker({}));
      expect(result.result).toBe(3);
      expect(result.error).toBeUndefined();
    }),
  );

  it.effect("accumulates helper output separately from returned data", () =>
    Effect.gen(function* () {
      const result = yield* executor.execute(
        `
        const attachment = {
          _tag: "ToolFile",
          name: "photo.png",
          mimeType: "image/png",
          encoding: "base64",
          data: "iVBORw0KGgo=",
          byteLength: 8,
        };
        const values = [
          emit("hello"),
          emit(attachment),
          emit({ type: "text", text: "mcp hello" }),
          emit({ type: "image", data: "Zm9v", mimeType: "image/png" }),
          emit({ type: "audio", data: "SUQz", mimeType: "audio/mpeg" }),
          emit({
            type: "resource",
            resource: { uri: "executor-file:///report.pdf", mimeType: "application/pdf", blob: "JVBERg==" },
          }),
          emit({
            type: "resource_link",
            uri: "executor-file:///remote.pdf",
            name: "remote.pdf",
            mimeType: "application/pdf",
          }),
          emit({ arbitrary: true }),
        ];
        return { values: values.map((value) => value === undefined), keptReturn: true };
        `,
        makeTestInvoker({}),
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toEqual({
        values: [true, true, true, true, true, true, true, true],
        keptReturn: true,
      });
      expect(result.output).toEqual([
        { type: "content", content: { type: "text", text: "hello" } },
        {
          type: "file",
          file: {
            _tag: "ToolFile",
            name: "photo.png",
            mimeType: "image/png",
            encoding: "base64",
            data: "iVBORw0KGgo=",
            byteLength: 8,
          },
        },
        { type: "content", content: { type: "text", text: "mcp hello" } },
        { type: "content", content: { type: "image", data: "Zm9v", mimeType: "image/png" } },
        { type: "content", content: { type: "audio", data: "SUQz", mimeType: "audio/mpeg" } },
        {
          type: "content",
          content: {
            type: "resource",
            resource: {
              uri: "executor-file:///report.pdf",
              mimeType: "application/pdf",
              blob: "JVBERg==",
            },
          },
        },
        {
          type: "content",
          content: {
            type: "resource_link",
            uri: "executor-file:///remote.pdf",
            name: "remote.pdf",
            mimeType: "application/pdf",
          },
        },
        { type: "content", content: { type: "text", text: '{"arbitrary":true}' } },
      ]);
    }),
  );

  it.effect("recovers prose-wrapped fenced async arrow input", () =>
    Effect.gen(function* () {
      const result = yield* executor.execute(
        ["Use this snippet.", "", "```ts", "async () => 42", "```"].join("\n"),
        makeTestInvoker({}),
      );

      expect(result.result).toBe(42);
      expect(result.error).toBeUndefined();
    }),
  );

  it.effect("invokes a tool and returns its result", () =>
    Effect.gen(function* () {
      const invoker = makeTestInvoker({
        "math.add": (args) => {
          const { a, b } = args as { a: number; b: number };
          return { sum: a + b };
        },
      });

      const result = yield* executor.execute(
        `
        const res = await tools.math.add({ a: 5, b: 3 });
        return res.sum;
        `,
        invoker,
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toBe(8);
    }),
  );

  it("suspends the execution deadline while a tool dispatch is in flight", async () => {
    const timeoutMs = 100;
    const slowInvoker: SandboxToolInvoker = {
      invoke: () => Effect.sleep(timeoutMs * 3).pipe(Effect.as("slow result")),
    };
    const slowExecutor = makeQuickJsExecutor({ timeoutMs });

    const result = await Effect.runPromise(
      slowExecutor.execute("return await tools.slow.wait({});", slowInvoker),
    );

    expect(result.error).toBeUndefined();
    expect(result.result).toBe("slow result");
  });

  it("still times out continuous autonomous compute", async () => {
    const timeoutMs = 100;
    const timedExecutor = makeQuickJsExecutor({ timeoutMs });

    const result = await Effect.runPromise(
      timedExecutor.execute("while (true) {}", makeTestInvoker({})),
    );

    expect(result.result).toBeNull();
    expect(result.error).toBe(`QuickJS execution timed out after ${timeoutMs}ms`);
  });

  it("resets the execution deadline after a tool dispatch returns", async () => {
    const timeoutMs = 100;
    const slowInvoker: SandboxToolInvoker = {
      invoke: () => Effect.sleep(timeoutMs * 3).pipe(Effect.as("done")),
    };
    const timedExecutor = makeQuickJsExecutor({ timeoutMs });

    const result = await Effect.runPromise(
      timedExecutor.execute(
        `
        await tools.slow.wait({});
        while (true) {}
        `,
        slowInvoker,
      ),
    );

    expect(result.result).toBeNull();
    expect(result.error).toBe(`QuickJS execution timed out after ${timeoutMs}ms`);
  });

  it.effect("invokes multiple tools in sequence", () =>
    Effect.gen(function* () {
      const invoker = makeTestInvoker({
        "users.get": (args) => {
          const { id } = args as { id: number };
          return { id, name: `User ${id}` };
        },
        "users.greet": (args) => {
          const { name } = args as { name: string };
          return { message: `Hello, ${name}!` };
        },
      });

      const result = yield* executor.execute(
        `
        const user = await tools.users.get({ id: 42 });
        const greeting = await tools.users.greet({ name: user.name });
        return greeting.message;
        `,
        invoker,
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toBe("Hello, User 42!");
    }),
  );

  it.effect("handles tool errors", () =>
    Effect.gen(function* () {
      const invoker = makeTestInvoker({
        "db.query": () => {
          throw new Error("connection refused");
        },
      });

      const result = yield* executor.execute(
        `
        try {
          await tools.db.query({ sql: "SELECT 1" });
          return "should not reach";
        } catch (e) {
          return "caught: " + e.message;
        }
        `,
        invoker,
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toContain("caught:");
    }),
  );

  it.effect("internal defects reach the sandbox as an opaque generic only", () =>
    Effect.gen(function* () {
      // Plugin defect carrying sensitive context. The bridge's reject
      // path must strip everything except the canonical
      // "Internal tool error [<corrId>]" shape — or fall back to the
      // bare generic if the upstream invoker hasn't already stamped
      // the correlation id (this test exercises the latter path
      // because it bypasses makeExecutorToolInvoker).
      const invoker: SandboxToolInvoker = {
        invoke: () =>
          Effect.fail(
            Object.assign(
              new Error("Authorization: Bearer SECRET_TOKEN_xyz failed against host 10.0.0.5"),
              {
                stack: "Error\n    at /home/svc/executor/packages/plugins/foo:142:11",
              },
            ) as never,
          ),
      };

      const result = yield* executor.execute(
        `
        try {
          await tools.leaky.call({});
          return "should not reach";
        } catch (e) {
          return e.message;
        }
        `,
        invoker,
      );

      expect(result.error).toBeUndefined();
      const message = String(result.result);
      // Either the canonical opaque generic with a correlation id, or
      // the bare fallback. Neither must contain any sensitive context.
      expect(
        message === "Internal tool error" || /^Internal tool error \[[0-9a-f]{8}\]$/.test(message),
      ).toBe(true);
      expect(message).not.toContain("SECRET_TOKEN_xyz");
      expect(message).not.toContain("Authorization");
      expect(message).not.toContain("10.0.0.5");
      expect(message).not.toContain("packages/plugins");
    }),
  );

  it.effect("handles unknown tool path", () =>
    Effect.gen(function* () {
      const invoker = makeTestInvoker({});

      const result = yield* executor.execute(
        `
        try {
          await tools.nonexistent.thing({ x: 1 });
          return "should not reach";
        } catch (e) {
          return "caught: " + e.message;
        }
        `,
        invoker,
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toContain("caught:");
    }),
  );

  it.effect("captures console.log output", () =>
    Effect.gen(function* () {
      const result = yield* executor.execute(
        `
        console.log("hello from sandbox");
        console.warn("a warning");
        return "done";
        `,
        makeTestInvoker({}),
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toBe("done");
      expect(result.logs).toContainEqual("[log] hello from sandbox");
      expect(result.logs).toContainEqual("[warn] a warning");
    }),
  );

  it.effect("applies a memory limit by default", () =>
    Effect.gen(function* () {
      const defaultExecutor = makeQuickJsExecutor({ timeoutMs: 5_000 });

      const result = yield* defaultExecutor.execute(
        `
        return new ArrayBuffer(128 * 1024 * 1024).byteLength;
        `,
        makeTestInvoker({}),
      );

      expect(result.result).toBeNull();
      expect(result.error).toBeDefined();
    }),
  );

  it.effect("passes tool result into next tool call", () =>
    Effect.gen(function* () {
      const invoker = makeTestInvoker({
        "stripe.customers.list": () => ({
          data: [
            { id: "cus_1", email: "alice@example.com" },
            { id: "cus_2", email: "bob@example.com" },
          ],
        }),
        "stripe.invoices.create": (args) => {
          const { customer, amount } = args as { customer: string; amount: number };
          return { id: "inv_1", customer, amount };
        },
      });

      const result = yield* executor.execute(
        `
        const customers = await tools.stripe.customers.list();
        const invoice = await tools.stripe.invoices.create({
          customer: customers.data[0].id,
          amount: 5000,
        });
        return invoice;
        `,
        invoker,
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toEqual({
        id: "inv_1",
        customer: "cus_1",
        amount: 5000,
      });
    }),
  );

  it.effect("tools proxy throws a search hint on enumeration", () =>
    Effect.gen(function* () {
      const result = yield* executor.execute(
        `
        const outcomes = {};
        try {
          Object.keys(tools);
          outcomes.keys = "no error";
        } catch (e) {
          outcomes.keys = e instanceof Error ? e.message : String(e);
        }
        try {
          ({ ...tools.github });
          outcomes.spread = "no error";
        } catch (e) {
          outcomes.spread = e instanceof Error ? e.message : String(e);
        }
        return outcomes;
        `,
        makeTestInvoker({}),
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toEqual({
        keys: 'tools is a lazy proxy and cannot be enumerated. Use tools.search({ query: "..." }) to find tools, tools.search({ namespace: "<integration>", query: "" }) to list every tool in an integration, or tools.executor.coreTools.connections.list({}) to list saved connections.',
        spread:
          'tools.github is a lazy proxy and cannot be enumerated. Use tools.search({ query: "..." }) to find tools, tools.search({ namespace: "<integration>", query: "" }) to list every tool in an integration, or tools.executor.coreTools.connections.list({}) to list saved connections.',
      });
    }),
  );

  it.effect("tools proxy still invokes and chains after the enumeration traps", () =>
    Effect.gen(function* () {
      const result = yield* executor.execute(
        `
        try { Object.keys(tools); } catch {}
        return tools.a.b.c({});
        `,
        makeTestInvoker({ "a.b.c": () => "a.b.c" }),
      );

      expect(result.error).toBeUndefined();
      expect(result.result).toBe("a.b.c");
    }),
  );
});
