import { Effect } from "effect";

import { isMcpServingPath } from "../mcp/org-path";
import { canonicalMcpResource } from "./better-auth";

export const normalizeMcpOAuthRequest = async (
  request: Request,
  baseURL: string,
): Promise<Request> => {
  const url = new URL(request.url);
  const legacyEndpoint = /^\/api\/auth\/mcp\/(authorize|register|token)$/.exec(url.pathname)?.[1];
  if (legacyEndpoint) url.pathname = `/api/auth/oauth2/${legacyEndpoint}`;
  const resource = canonicalMcpResource(baseURL);
  const urlOrigin = new URL(resource).origin;
  const normalizeResource = (params: URLSearchParams) => {
    const requested = params.getAll("resource");
    if (!requested.length) params.set("resource", resource);
    else if (
      requested.every((value) => {
        const target = URL.parse(value);
        return (
          target !== null &&
          target.origin === urlOrigin &&
          !target.username &&
          !target.password &&
          !target.search &&
          !target.hash &&
          isMcpServingPath(target.pathname)
        );
      })
    )
      params.set("resource", resource);
  };
  if (
    request.method === "POST" &&
    url.pathname === "/api/auth/oauth2/register" &&
    request.headers.get("content-type")?.startsWith("application/json")
  ) {
    const metadata: unknown = await Effect.runPromise(
      Effect.tryPromise(() => request.clone().json()).pipe(Effect.orElseSucceed(() => null)),
    );
    if (
      metadata &&
      typeof metadata === "object" &&
      !("application_type" in metadata) &&
      "redirect_uris" in metadata &&
      Array.isArray(metadata.redirect_uris) &&
      metadata.redirect_uris.length > 0 &&
      metadata.redirect_uris.every((uri: unknown) => {
        const target = typeof uri === "string" ? URL.parse(uri) : null;
        return (
          target?.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
        );
      })
    ) {
      const headers = new Headers(request.headers);
      headers.delete("content-length");
      return new Request(url, {
        method: request.method,
        headers,
        body: JSON.stringify({ ...metadata, application_type: "native" }),
        signal: request.signal,
      });
    }
  }
  if (request.method === "GET" && url.pathname === "/api/auth/oauth2/authorize") {
    normalizeResource(url.searchParams);
    return new Request(url, request);
  }
  if (
    request.method === "POST" &&
    url.pathname === "/api/auth/oauth2/token" &&
    request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")
  ) {
    const body = new URLSearchParams(await request.text());
    normalizeResource(body);
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    return new Request(url, { method: request.method, headers, body, signal: request.signal });
  }
  return legacyEndpoint ? new Request(url, request) : request;
};
