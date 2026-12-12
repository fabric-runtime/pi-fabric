# MCP surface — Python

MCP defaults to mcporter discovery, OAuth cache, and pooled connections. Hosts may select exact Pi-owned servers with `mcp.nativeServers` without changing the guest API. All calls are awaited; arguments/results use native dictionaries. Discover uncertain schemas rather than guessing fields. Never launch another interpreter to call MCP.

```python
result = await mcp.context7.resolve_library_id(libraryName="react", query="hooks")
image_schema = await mcp.fal_ai.get_model_schema(endpoint_id="openai/gpt-image-2")
return {"result": result, "imageSchema": image_schema}
```

Names replace non-identifier characters with underscores; fal-ai/get-model-schema becomes fal_ai/get_model_schema. Names beginning with underscores cannot use Monty's direct capability attributes: call the exact discovered ref with `tools.call` or use `mcp.call` for original names. Tool results are server-defined, commonly containing text/content/structuredContent.

```python
return await mcp.call(server="my-server", tool="weird-tool-name", args={"q": "x"})
```

`await mcp.servers()` returns server metadata (never credentials); `await mcp.reload()` reloads pooled configuration and returns servers. `mcp.register` accepts name, optional description, command/args/cwd/env for stdio or baseUrl/headers for HTTP, and overwrite. It registers an ephemeral server after approval until reload/shutdown, not a persisted configuration entry.

Worked example: Floo is a remote Streamable HTTP server (Floo - build and run production web apps with your agent: hosting, Postgres, auth, scheduled jobs and storage, managed through MCP). Register it with `baseUrl` instead of a command, and send a Floo API key as a Bearer header. Keep the key host-side in the `FLOO_KEY` environment variable (or in mcporter configuration); the value shown below is a placeholder, never a literal key in a program. Floo also supports OAuth; see https://getfloo.com/docs/guides/mcp for both auth options.

```python
await mcp.register(name="floo", description="Floo - build and run production web apps with your agent", baseUrl="https://api.getfloo.com/mcp", headers={"Authorization": "Bearer $FLOO_KEY"})
return await mcp.floo.list_apps()
```

```python
return await tools.describe(ref="mcp.context7.resolve_library_id")
```

Inspect inputSchema first and outputSchema when supplied. `tools.search` discovers current refs; `tools.search(query=..., searchMode="semantic")` is opt-in Jev ranking (enable under /fabric settings → MCP; block individual cached servers there). `tools.call(ref=..., args=...)` invokes a computed one. Pi-owned servers have `transport: "pi"` in server metadata; manage them with Pi's `/mcp`, not `mcp.reload` or `mcp.register`. There is no automatic transport fallback. Native results keep Fabric's text/content/structuredContent shape after native middleware redaction. `mcp.disableOAuth` controls mcporter only; Pi owns native authentication. Calls respect mcp.callTimeoutMs. mcp.enabled=False disables this surface. Never expose credentials in model results.
