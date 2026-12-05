import {
  googleCatalog,
  googleDiscoveryAdapter,
} from "@executor-js/plugin-openapi/providers/google";
import {
  microsoftCatalog,
  microsoftGraphAdapter,
} from "@executor-js/plugin-openapi/providers/microsoft";
import { openApiHttpPlugin } from "@executor-js/plugin-openapi/api";
import { mcpHttpPlugin } from "@executor-js/plugin-mcp/api";
import { graphqlHttpPlugin } from "@executor-js/plugin-graphql/api";
import { toolkitsPlugin } from "@executor-js/plugin-toolkits/server";
import { remoteSecretsPlugin } from "@executor-js/plugin-remote-secrets";

import { currentCallerToken } from "./caller-token";

// Shared workers serve many tenants, so nothing tenant-controlled may run as a
// host process: stdio MCP stays off and there is no local secret backend. The
// only credential provider is the remote store, reached with the caller's token.
export const sharedPlugins = (credentialsUrl: string, activeToolkitSlug?: string) =>
  [
    openApiHttpPlugin({
      presets: [...googleCatalog, ...microsoftCatalog],
      specFormats: [googleDiscoveryAdapter, microsoftGraphAdapter],
    }),
    mcpHttpPlugin({ dangerouslyAllowStdioMCP: false }),
    graphqlHttpPlugin(),
    toolkitsPlugin({ activeToolkitSlug }),
    remoteSecretsPlugin({ url: credentialsUrl, callerToken: currentCallerToken }),
  ] as const;
