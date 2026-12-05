import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer, Predicate, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ProviderItemId } from "@executor-js/sdk";

import { makeRemoteProvider } from "./index";

const decodeValue = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ value: Schema.String })),
);

const storeLayer = (store: Map<string, string>, seen: string[]) =>
  Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request) =>
      Effect.promise(async () => {
        seen.push(`${request.method} ${request.headers.authorization ?? ""}`);
        const id = decodeURIComponent(new URL(request.url).pathname.split("/items/")[1] ?? "");
        let response: Response;
        if (request.method === "GET") {
          const value = store.get(id);
          response =
            value === undefined ? new Response(null, { status: 404 }) : Response.json({ value });
        } else if (request.method === "PUT") {
          const body = Predicate.isTagged(request.body, "Uint8Array")
            ? decodeValue(new TextDecoder().decode(request.body.body))
            : { value: "" };
          store.set(id, body.value);
          response = new Response(null, { status: 204 });
        } else {
          store.delete(id);
          response = new Response(null, { status: 204 });
        }
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );

describe("remote secrets provider", () => {
  it.effect("reads, writes and deletes with the caller's token", () =>
    Effect.gen(function* () {
      const store = new Map<string, string>();
      const seen: string[] = [];
      const provider = makeRemoteProvider({
        url: "https://store.internal/cells/",
        callerToken: () => "caller-token",
        httpClientLayer: storeLayer(store, seen),
      });
      const id = ProviderItemId.make("connection:user:gmail:default:token");
      expect(yield* provider.get(id)).toBeNull();
      yield* provider.set!(id, "v1");
      expect(yield* provider.get(id)).toBe("v1");
      yield* provider.delete!(id);
      expect(yield* provider.has!(id)).toBe(false);
      expect(seen.every((line) => line.endsWith("Bearer caller-token"))).toBe(true);
    }),
  );

  it.effect("fails closed without a caller token", () =>
    Effect.gen(function* () {
      const provider = makeRemoteProvider({
        url: "https://store.internal",
        callerToken: () => undefined,
        httpClientLayer: storeLayer(new Map(), []),
      });
      const exit = yield* Effect.exit(provider.get(ProviderItemId.make("oauth:org:x:y")));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});
