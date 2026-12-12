# @picsha-ai/mcp-server

The official Model Context Protocol (MCP) proxy server for the **Picsha AI** platform.

This package provides a secure, local `stdio` proxy that connects your LLM and AI agents (like Claude Desktop or OpenClaw) directly to your Picsha AI environment. By running locally, the server is natively enabled to securely read local files and utilize Picsha's direct-to-S3 upload pipelines.

## Installation & Configuration

You do not need to install this package permanently. You can run it dynamically via `npx`. 

### Claude Desktop / OpenClaw

Add the following to your `claude_desktop_config.json` or `openclaw.json`:

```json
{
  "mcpServers": {
    "picsha-ai": {
      "command": "npx",
      "args": [
        "-y",
        "@picsha-ai/mcp-server@latest"
      ],
      "env": {
        "PICSHA_API_TOKEN": "<YOUR_API_TOKEN_HERE>"
      }
    }
  }
}
```

## Security & Multi-Tenancy

You can generate a `PICSHA_API_TOKEN` via your Picsha Admin Dashboard. If you don't have an account yet, start at [picsha.ai/mcp](https://www.picsha.ai/mcp?utm_source=github&utm_medium=readme&utm_campaign=mcp). By default, this token grants the AI agent administrative access across your entire organization's library.

**Acting for one of your users**: Set `PICSHA_EXTERNAL_USER_ID` to a user's id and the server sends it as the `x-external-user-id` header on every Picsha API call it makes. What the agent uploads is then recorded as owned by that user:

```json
      "env": {
        "PICSHA_API_TOKEN": "<YOUR_API_TOKEN>",
        "PICSHA_EXTERNAL_USER_ID": "user_123"
      }
```

**This does not sandbox the agent.** With an organization token, search, listing and the asset tools still reach your whole organization's library: the REST API this package calls does not narrow reads by that header. Use this package for single-user and internal agents.

If you are embedding an agent in an end-user Slack bot or a customer-facing SaaS product, and one user's agent must not see another user's assets, connect to the hosted MCP endpoint instead. There the same header confines the session to that user. See [picsha.ai/docs/mcp](https://www.picsha.ai/docs/mcp?utm_source=github&utm_medium=readme&utm_campaign=mcp).

A personal token — one that does not belong to an organization — is always limited to its owner's assets, and `PICSHA_EXTERNAL_USER_ID` has no effect with it.

## Available Tools

This MCP server provides the following capabilities to your LLM:
* `search_assets`: Perform exact or hybrid semantic vector searches across your media.
* `get_asset`: Retrieve deep metadata profiles for resources.
* `upload_asset`: Automatically infers MIME types and effortlessly uploads local files into Picsha's asynchronous AI ingest pipeline.
* `get_rendered_asset_url`: Builds a delivery URL with on-the-fly image transformations and generative edits.
* `render_asset_preview`, `poll_render`: Render a transformation and return the image to the model; poll a long-running generative render.
* `trigger_url_ingest`: Ingest public web media directly into the DAM.
* `list_recent_assets`, `update_asset`, `delete_asset`, `restore_asset`: Browse and manage assets, including the trash.
* `reanalyze_asset`, `summarize_asset`, `moderate_asset`: Re-run AI analysis, summarize a document, set a moderation status.
* `create_dam_group`, `link_assets`: Group assets and record relationships between them.
* `escalate_to_support`: Send a support request to the Picsha team.

It also ships three prompts: `analyze_asset_profile`, `generate_social_campaign` and `mimi_generative_edit`.

## Troubleshooting

### Claude Desktop Hangs or Fails to Connect
If you are using macOS and Claude Desktop gets stuck connecting to the MCP (or the tools never show up), it is likely due to `npx` dropping standard input/output streams. To fix this:

1. Install the server globally instead of using `npx`:
   ```bash
   npm install -g @picsha-ai/mcp-server
   ```
2. Update your `claude_desktop_config.json` to point directly to the installed binary:
   ```json
   {
     "mcpServers": {
       "picsha-ai": {
         "command": "picsha-ai-mcp",
         "args": [],
         "env": {
           "PICSHA_API_TOKEN": "<YOUR_API_TOKEN_HERE>"
         }
       }
     }
   }
   ```
3. Restart Claude Desktop.

## License

[MIT](LICENSE)
