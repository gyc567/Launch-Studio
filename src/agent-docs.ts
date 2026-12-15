export const agentGuide = `# 分镜工坊 Demo

1. POST /api/session with JSON {"code":"…"} using your isolated Demo access
   code. Use a cookie jar for the returned HttpOnly session.
2. Over REST, POST /api/generate with {"kind":"agent-api","intro":"One product sentence"}.
   The response identifies a pre-made sample with mode "demo".
3. GET /api/assets/copy with the same session to download the sample copy.

The same Agent API example offers MCP at POST /mcp using Streamable HTTP
(2025-11-25). Pass the authenticated Cookie on each call and send
Accept: application/json, text/event-stream. Send initialize, then
notifications/initialized, then tools/list. Use MCP-Protocol-Version:
2025-11-25 after initialization. Call preview_launch with arguments
{"intro":"One product sentence"} to get the sample and its asset paths.
Fetch the paths with the same session.

This preset serves the bundled campaign without calling inference services.
`
