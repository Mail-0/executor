import { Effect, Layer } from "effect";
import {
  ArtifactUsageObserver,
  CodeExecutorProvider,
  consoleErrorCapture,
  DbProvider,
  EngineDecoratorNoop,
  ExecutorApp,
  HostConfig,
  IdentityProvider,
  PluginsProvider,
  textFailureStrategy,
  Unauthorized,
  makeMcpBuildServer,
  type ExecutorDbHandle,
  type Principal,
} from "@executor-js/api/server";
import { authenticated, McpAuthProvider, unauthorized } from "@executor-js/host-mcp";
import {
  inMemoryMcpSessionsLayer,
  makeInMemoryMcpSessionStore,
} from "@executor-js/host-mcp/in-memory-session-store";
import { makeQuickJsExecutor } from "@executor-js/runtime-quickjs";

import { sharedPlugins } from "./plugins";
import {
  bearerToken,
  verifyDispatchToken,
  type DispatchPublicKey,
  type DispatchVerificationOptions,
} from "./token";

/** The subject a tenant-level call (empty `subject` claim) acts as. */
export const TENANT_SUBJECT = "tenant";

export interface CellAppOptions {
  readonly tenant: string;
  readonly db: ExecutorDbHandle;
  readonly publicKey: DispatchPublicKey | undefined;
  readonly verification: Pick<
    DispatchVerificationOptions,
    "expectedWorker" | "allowLegacy" | "legacyPublicKey"
  >;
  readonly credentialsUrl: string;
  readonly webBaseUrl: string;
  readonly sessionIdleMs: number;
  readonly maxSessions: number;
}

export interface CellApp {
  readonly handler: (request: Request) => Promise<Response>;
  /** Close this cell's abandoned `/mcp` sessions. */
  readonly sweepSessions: () => Promise<void>;
  readonly openSessions: () => number;
  readonly dispose: () => Promise<void>;
}

const principalFor = (tenant: string, subject: string): Principal => ({
  accountId: subject || TENANT_SUBJECT,
  organizationId: tenant,
  organizationName: tenant,
  email: "",
  name: null,
  avatarUrl: null,
  roles: [],
});

/** One tenant's Executor app, bound to that tenant's cell and nothing else. */
export const makeCellApp = (options: CellAppOptions): CellApp => {
  const principalOf = (request: Request): Principal | null => {
    const token = bearerToken(request);
    const claims = token
      ? verifyDispatchToken(token, options.publicKey, {
          ...options.verification,
          expectedAudience: "executor-data",
          expectedOp: "data",
        })
      : null;
    return claims && claims.tenant === options.tenant
      ? principalFor(claims.tenant, claims.subject)
      : null;
  };

  const identity = Layer.succeed(IdentityProvider)({
    authenticate: (request) => {
      const principal = principalOf(request);
      return principal ? Effect.succeed(principal) : Effect.fail(new Unauthorized({}));
    },
  });

  const db = Layer.succeed(DbProvider)(options.db);
  const codeExecutor = Layer.sync(CodeExecutorProvider, () => makeQuickJsExecutor());
  const pluginsProvider = Layer.succeed(PluginsProvider)({
    plugins: (context) =>
      sharedPlugins(
        options.credentialsUrl,
        context?.mcpResource?.kind === "toolkit" ? context.mcpResource.slug : undefined,
      ),
  });
  const hostConfig = Layer.succeed(HostConfig)({
    allowLocalNetwork: false,
    webBaseUrl: options.webBaseUrl,
    oauthCallbackPath: "/api/oauth/callback",
  });

  // `/mcp` sessions live in this cell's process and are owned by the
  // (tenant, subject) that opened them; each request re-presents a fresh token.
  // A session ends on its owner's DELETE; one the client never closed is closed
  // after `sessionIdleMs` unused, and the cell holds at most `maxSessions`.
  const mcpSessions = makeInMemoryMcpSessionStore(
    makeMcpBuildServer(
      Layer.mergeAll(db, pluginsProvider, hostConfig, codeExecutor, EngineDecoratorNoop),
    ),
    {
      webBaseUrl: options.webBaseUrl,
      idleMs: options.sessionIdleMs,
      maxSessions: options.maxSessions,
    },
  );
  const mcpAuth = Layer.succeed(McpAuthProvider)({
    discoveryRoutes: [],
    resourceMetadataUrl: (request) =>
      `${new URL(request.url).origin}/.well-known/oauth-protected-resource`,
    authenticate: (request) => {
      const principal = principalOf(request);
      return Effect.succeed(principal ? authenticated(principal) : unauthorized());
    },
  });

  const { toWebHandler } = ExecutorApp.make({
    plugins: sharedPlugins(options.credentialsUrl),
    providers: {
      identity,
      db,
      engine: { codeExecutor, decorator: EngineDecoratorNoop },
      plugins: { provider: pluginsProvider, config: hostConfig },
      mcp: { auth: mcpAuth, sessions: inMemoryMcpSessionsLayer(mcpSessions) },
      errorCapture: consoleErrorCapture("shared"),
    },
    config: { mountPrefix: "/api", failure: textFailureStrategy },
    boot: Layer.mergeAll(
      identity,
      Layer.succeed(ArtifactUsageObserver)(() => Effect.void),
    ),
  });

  // The approval page and the platform read and answer a paused browser-mode
  // execution here, as the session's owner.
  const approvals = async (request: Request): Promise<Response> => {
    const principal = principalOf(request);
    if (!principal) return new Response("unauthorized", { status: 401 });
    return (
      (await mcpSessions.handlePausedRequest(request, principal)) ??
      (await mcpSessions.handleApprovalRequest(request, principal)) ??
      new Response("not found", { status: 404 })
    );
  };

  const web = toWebHandler();
  return {
    handler: (request) =>
      new URL(request.url).pathname.startsWith("/api/mcp-sessions/")
        ? approvals(request)
        : web.handler(request),
    sweepSessions: mcpSessions.sweep,
    openSessions: mcpSessions.size,
    dispose: async () => {
      await mcpSessions.close();
      await web.dispose();
      await options.db.close();
    },
  };
};
