import { Effect, Layer } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";
import {
  definePlugin,
  ProviderItemId,
  ProviderKey,
  StorageError,
  type CredentialProvider,
} from "@executor-js/sdk";

// ---------------------------------------------------------------------------
// Credential provider backed by a host-owned HTTP store, for multi-tenant
// workers that must not hold a standing credential for every tenant.
//
// Every request carries the CALLER's own short-lived token (the one the host
// authenticated the inbound request with). The store derives the tenant and
// subject from that token and the owner partition from the item id, so a
// worker can only reach the credentials of callers it is serving right now.
//
//   GET    {url}/items/{id}  -> 200 { "value": "<value>" } | 404
//   PUT    {url}/items/{id}  <- { "value": "<value>" }
//   DELETE {url}/items/{id}
// ---------------------------------------------------------------------------

export interface RemoteSecretsPluginConfig {
  readonly url: string;
  /** The inbound caller's token for this request; undefined fails closed. */
  readonly callerToken: () => string | undefined;
  readonly httpClientLayer?: Layer.Layer<HttpClient.HttpClient>;
}

const REMOTE_PROVIDER_KEY = ProviderKey.make("remote");
const REQUEST_TIMEOUT = "5 seconds";

const makeRemoteProvider = (config: RemoteSecretsPluginConfig): CredentialProvider => {
  const base = config.url.trim().replace(/\/+$/, "");
  const httpClientLayer = config.httpClientLayer ?? FetchHttpClient.layer;
  const itemUrl = (id: ProviderItemId) => `${base}/items/${encodeURIComponent(id)}`;
  const fail = (operation: string, cause?: unknown) =>
    new StorageError({ message: `remote secrets ${operation} failed`, cause });

  const send = (operation: string, request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      const token = config.callerToken();
      if (!token) return yield* fail(operation, "no caller token");
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(HttpClientRequest.bearerToken(request, token)).pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError((cause) => fail(operation, cause)),
      );
      if (response.status === 403) {
        return yield* new StorageError({
          message: "Credential store denied access",
          cause: response.status,
          credentialForbidden: true,
        });
      }
      return response;
    }).pipe(Effect.provide(httpClientLayer));

  const get = (id: ProviderItemId) =>
    send("get", HttpClientRequest.get(itemUrl(id))).pipe(
      Effect.flatMap((response) => {
        if (response.status === 404) return Effect.succeed(null);
        if (response.status < 200 || response.status >= 300) {
          return Effect.fail(fail("get", `status ${response.status}`));
        }
        return response.json.pipe(
          Effect.mapError((cause) => fail("get", cause)),
          Effect.flatMap((body) =>
            typeof body === "object" &&
            body !== null &&
            "value" in body &&
            typeof body.value === "string"
              ? Effect.succeed(body.value)
              : Effect.fail(fail("get", "malformed body")),
          ),
        );
      }),
    );

  const expectOk = (operation: string) => (response: { readonly status: number }) =>
    response.status >= 200 && response.status < 300
      ? Effect.void
      : Effect.fail(fail(operation, `status ${response.status}`));

  return {
    key: REMOTE_PROVIDER_KEY,
    writable: true,
    get,
    has: (id) => get(id).pipe(Effect.map((value) => value !== null)),
    set: (id, value) =>
      send(
        "put",
        HttpClientRequest.make("PUT")(itemUrl(id)).pipe(
          HttpClientRequest.bodyJsonUnsafe({ value }),
        ),
      ).pipe(Effect.flatMap(expectOk("put"))),
    delete: (id) =>
      send("delete", HttpClientRequest.make("DELETE")(itemUrl(id))).pipe(
        Effect.flatMap((response) =>
          response.status === 404 ? Effect.void : expectOk("delete")(response),
        ),
      ),
  };
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Tokens and secret values cross this link, so it must be TLS unless it never leaves the host. */
const isSecureStoreUrl = (url: string): boolean => {
  const parsed = URL.parse(url);
  if (!parsed) return false;
  return (
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))
  );
};

export const remoteSecretsPlugin = definePlugin((options?: RemoteSecretsPluginConfig) => {
  if (!options?.url || !isSecureStoreUrl(options.url)) {
    // oxlint-disable-next-line executor/no-try-catch-or-throw, executor/no-error-constructor -- boundary: a provider with no store is unusable; fail loud at construction
    throw new Error("remoteSecretsPlugin requires an https `url` (http only for loopback)");
  }
  return {
    id: "remoteSecrets" as const,
    storage: () => ({}),
    credentialProviders: (): readonly CredentialProvider[] => [makeRemoteProvider(options)],
  };
});

export { makeRemoteProvider };
