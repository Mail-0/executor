import type { KeyObject } from "node:crypto";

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
  type ExecutorDbHandle,
  type Principal,
} from "@executor-js/api/server";
import { makeQuickJsExecutor } from "@executor-js/runtime-quickjs";

import { sharedPlugins } from "./plugins";
import { bearerToken, verifyDispatchToken } from "./token";

/** The subject a tenant-level call (empty `subject` claim) acts as. */
export const TENANT_SUBJECT = "tenant";

export interface CellAppOptions {
  readonly tenant: string;
  readonly db: ExecutorDbHandle;
  readonly publicKey: KeyObject;
  readonly credentialsUrl: string;
  readonly webBaseUrl: string;
}

export interface CellApp {
  readonly handler: (request: Request) => Promise<Response>;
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
  const identity = Layer.succeed(IdentityProvider)({
    authenticate: (request) => {
      const token = bearerToken(request);
      const claims = token ? verifyDispatchToken(token, options.publicKey) : null;
      return claims && claims.tenant === options.tenant
        ? Effect.succeed(principalFor(claims.tenant, claims.subject))
        : Effect.fail(new Unauthorized({}));
    },
  });

  const plugins = sharedPlugins(options.credentialsUrl);
  const { toWebHandler } = ExecutorApp.make({
    plugins,
    providers: {
      identity,
      db: Layer.succeed(DbProvider)(options.db),
      engine: {
        codeExecutor: Layer.sync(CodeExecutorProvider, () => makeQuickJsExecutor()),
        decorator: EngineDecoratorNoop,
      },
      plugins: {
        provider: Layer.succeed(PluginsProvider)({
          plugins: (context) =>
            sharedPlugins(
              options.credentialsUrl,
              context?.mcpResource?.kind === "toolkit" ? context.mcpResource.slug : undefined,
            ),
        }),
        config: Layer.succeed(HostConfig)({
          allowLocalNetwork: false,
          webBaseUrl: options.webBaseUrl,
          oauthCallbackPath: "/api/oauth/callback",
        }),
      },
      errorCapture: consoleErrorCapture("shared"),
    },
    config: { mountPrefix: "/api", failure: textFailureStrategy },
    boot: Layer.mergeAll(
      identity,
      Layer.succeed(ArtifactUsageObserver)(() => Effect.void),
    ),
  });

  const web = toWebHandler();
  return {
    handler: web.handler,
    dispose: async () => {
      await web.dispose();
      await options.db.close();
    },
  };
};
