import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { composePluginApi } from "@executor-js/api/server";
import { scenario } from "../src/scenario";
import { Api, Target } from "../src/services";

const api = composePluginApi([] as const);

scenario(
  "SDK discovers the self-host MCP authorization server",
  {},
  Effect.gen(function* () {
    const target = yield* Target;
    const { client: makeApiClient } = yield* Api;
    const identity = yield* target.newIdentity();
    const client = yield* makeApiClient(api, identity);
    const resource = new URL("/mcp", target.baseUrl);
    const discovery = yield* client.oauth.probe({ payload: { url: resource.href } });

    expect(discovery.issuer).toBe(new URL("/api/auth", resource).href);
    expect(discovery.registrationEndpoint).toBe(
      new URL("/api/auth/oauth2/register", resource).href,
    );
    expect(discovery.authorizationUrl).toBe(new URL("/api/auth/oauth2/authorize", resource).href);
    expect(discovery.tokenUrl).toBe(new URL("/api/auth/oauth2/token", resource).href);
  }),
);
