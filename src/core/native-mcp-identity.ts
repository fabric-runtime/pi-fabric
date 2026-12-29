import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Pi 0.99 preserves raw MCP identity in namespace/label, not its hashed tool name. */
export function nativeMcpIdentity(
  definition: Pick<ToolDefinition, "name" | "label" | "namespace">,
): { server: string; tool: string } | undefined {
  const namespace = definition.namespace?.name;
  if (!namespace?.startsWith("mcp__") || !definition.name.startsWith("mcp__")) return undefined;
  const nsServer = namespace.slice(5);
  if (!nsServer) return undefined;
  // Pi sanitizes hyphens to underscores in namespace.name (`mcp__my_server`) while
  // keeping the raw server name in `namespace.aliases` and `label` (`my-server/tool`).
  const candidates = [
    nsServer,
    ...(definition.namespace?.aliases ?? []).filter(
      (alias) => alias && alias !== nsServer && alias.replace(/-/g, "_") === nsServer,
    ),
  ];
  for (const server of candidates) {
    const prefix = `${server}/`;
    if (definition.label.startsWith(prefix)) {
      const tool = definition.label.slice(prefix.length);
      return tool ? { server, tool } : undefined;
    }
  }
  return undefined;
}

export function isSelectedNativeMcpTool(
  definition: Pick<ToolDefinition, "name" | "label" | "namespace">,
  servers: readonly string[] = [],
): boolean {
  const identity = nativeMcpIdentity(definition);
  return identity !== undefined && servers.includes(identity.server);
}
// Pi's MCP extension registers these while any connected server offers
// resources and re-registers them hidden when none does (syncResourceTools in
// Pi's extensions/mcp). Mirrors the resource half of Pi's isMcpToolName, which
// Pi does not export from its package entry.
const PI_MCP_RESOURCE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

/** Whether a tool is one of Pi's MCP resource tools, whose registration follows server state. */
function isPiMcpResourceToolName(name: string): boolean {
  return PI_MCP_RESOURCE_TOOL_NAMES.has(name);
}

/**
 * Whether a tool is managed by Pi's built-in MCP extension: either a server tool
 * (`mcp__*` in an `mcp__*` namespace, including servers whose raw name contains
 * hyphens) or one of Pi's three MCP resource tools. Pi registers and hides these
 * asynchronously as servers connect or disconnect, so listing them in the cached
 * system prompt roster invalidates provider prefix caches.
 */
export function isPiMcpTool(
  definition: Pick<ToolDefinition, "name" | "namespace">,
): boolean {
  return (
    isPiMcpResourceToolName(definition.name) ||
    (definition.name.startsWith("mcp__") && Boolean(definition.namespace?.name?.startsWith("mcp__")))
  );
}
