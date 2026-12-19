#!/usr/bin/env node
import {
    McpServer,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "fs/promises";
import path from "path";
import mime from "mime-types";
import fetch from "node-fetch";
import sharp from "sharp";
import { createRequire } from "module";
import { s3KeyFromPresignedUrl } from "./uploadKey.js";
import { startUsageReporting } from "./telemetry.js";

const PACKAGE_VERSION: string = createRequire(import.meta.url)("../package.json").version;

let PICSHA_API_URL = process.env.PICSHA_API_URL || "https://api.picsha.ai/v1";
if (PICSHA_API_URL.includes('{{')) {
    PICSHA_API_URL = "https://api.picsha.ai/v1";
}
const PICSHA_API_TOKEN = process.env.PICSHA_API_TOKEN || process.env.PICSHA_API_KEY;
const PICSHA_EXTERNAL_USER_ID = process.env.PICSHA_EXTERNAL_USER_ID;

if (!PICSHA_API_TOKEN) {
    console.error("PICSHA_API_TOKEN or PICSHA_API_KEY environment variable is required.");
    process.exit(1);
}

const server = new McpServer({
    name: "picsha-ai",
    version: "1.0.0"
});

// The names of this server's own tools, noted as each is registered below. A
// usage report names a tool only when it is one of these (telemetry.ts).
const ownTools = new Set<string>();
const registerTool = server.tool.bind(server) as (...args: any[]) => any;
server.tool = ((name: string, ...rest: any[]) => {
    ownTools.add(name);
    return registerTool(name, ...rest);
}) as typeof server.tool;

async function fetchThumb(url: string): Promise<{ base64: string; mimeType: string } | null> {
    try {
        const res = await fetch(url, {
            headers: { "Authorization": `Bearer ${PICSHA_API_TOKEN}` }
        });
        if (!res.ok) {
            console.error(`Thumbnail fetch failed (${res.status}): ${url}`);
            return null;
        }
        const buf = await res.arrayBuffer();
        return {
            base64: Buffer.from(buf).toString("base64"),
            mimeType: res.headers.get("content-type") || "image/webp"
        };
    } catch (e: any) {
        console.error(`Thumbnail fetch error: ${e.message}`);
        return null;
    }
}

// Params that trigger billed generative work — these URLs are rejected when
// fetched anonymously (at api.picsha.ai and at the CDN edge) unless signed.
const GENERATIVE_KEYS = ["mimi", "mimi_bg", "gen_rem", "gen_fill", "gen_mask"];
function isGenerativeParams(params: URLSearchParams): boolean {
    return GENERATIVE_KEYS.some(k => params.has(k)) || params.get("bg_rem") === "true";
}

/**
 * Mint a publicly fetchable CDN render URL for generative params via
 * sign-delivery. The signature is bound to the CDN path + query, so the
 * returned URL works in a browser / <img> / curl with no Authorization.
 */
async function signedCdnRenderUrl(id: string, params: URLSearchParams): Promise<string> {
    const queryParams: Record<string, string> = {};
    for (const [k, v] of params.entries()) queryParams[k] = v;
    const res = await apiRequest(`/assets/${id}/sign-delivery`, {
        method: "POST",
        body: JSON.stringify({ urlPath: `/render/${id}`, queryParams })
    });
    return `https://cdn.picsha.ai/render/${id}?${params.toString()}&sig=${res.signature}`;
}

async function apiRequest(endpoint: string, options: any = {}): Promise<any> {
    const url = `${PICSHA_API_URL}${endpoint}`;
    const headers: Record<string, string> = {
        "Authorization": `Bearer ${PICSHA_API_TOKEN}`
    };
    // Only declare a JSON body when one exists — fastify 400s on
    // "Content-Type: application/json" with an empty body (bodyless DELETE/POST).
    if (options.body) {
        headers["Content-Type"] = "application/json";
    }

    if (PICSHA_EXTERNAL_USER_ID) {
        headers["x-external-user-id"] = PICSHA_EXTERNAL_USER_ID;
    }

    const response = await fetch(url, {
        ...options,
        headers: {
            ...headers,
            ...options.headers
        }
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Picsha API error (${response.status}): ${errorText}`);
    }

    return (await response.json()) as any;
}

server.tool(
    "search_assets",
    "Search for assets in the Picsha AI platform using vector or standard keyword search. Note: Results cover every asset the configured API key can reach: the whole organization for an organization key, or the owner's own assets for a personal key. Setting PICSHA_EXTERNAL_USER_ID does not narrow them to one user.",
    {
        query: z.string().describe("The search query string. You can append natural language dates/actions like 'added today' or 'uploaded last week' to filter by time."),
        mode: z.enum(["ai", "standard"]).optional().default("ai").describe("Search mode. 'ai' uses vector hybrid search, 'standard' uses exact keyword / tag matching."),
        threshold: z.number().min(0).max(1).optional().describe("Leave this out: the server already drops 'ai' matches that are not similar enough to the query. Setting it turns that off and instead cuts on the relevance score (0-1), which is relative to the best match, so good matches can be lost. Set it only to keep just the very closest matches."),
        sort: z.enum(["relevance", "newest", "oldest"]).optional().default("relevance").describe("Sort order for the results")
    },
    async ({ query, mode, threshold, sort }) => {
        try {
            let apiSort: string = sort;
            if (sort === "newest") apiSort = "created-desc";
            if (sort === "oldest") apiSort = "created-asc";

            const results = await apiRequest("/search", {
                method: "POST",
                body: JSON.stringify({ query, mode, threshold, sort: apiSort })
            });

            // Top 5 results only
            const topResults = ((results?.results || []) as any[]).slice(0, 5);

            // Fetch w=80 (JSON embed for inline widget) and w=400 (tool panel image block) concurrently
            const thumbResults = await Promise.all(
                topResults.map(async (asset: any) => {
                    const baseUrl = `${PICSHA_API_URL}/assets/${asset.id}/render`;
                    const [small, large] = await Promise.all([
                        fetchThumb(`${baseUrl}?w=80&fmt=webp&proxy=true`),
                        fetchThumb(`${baseUrl}?w=400&fmt=webp&proxy=true`)
                    ]);
                    return { small, large };
                })
            );

            const content: any[] = [];

            for (let i = 0; i < topResults.length; i++) {
                const asset = topResults[i];
                const { small, large } = thumbResults[i];

                // Embed w=200 base64 in JSON so Claude can use it in inline widgets
                content.push({
                    type: "text",
                    text: JSON.stringify({
                        ...asset,
                        thumbnail_url: `${PICSHA_API_URL}/assets/${asset.id}/render?w=600&h=600&fit=cover&pos=face&fmt=webp`,
                        thumbnail_b64: small
                            ? `data:${small.mimeType};base64,${small.base64}`
                            : null
                    }, null, 2)
                });

                // w=400 image block for the tool panel
                if (large) {
                    content.push({
                        type: "image",
                        data: large.base64,
                        mimeType: large.mimeType
                    });
                }
            }

            return {
                content
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error searching assets: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "get_asset",
    "Retrieve detailed metadata and AI analysis results for a specific asset",
    {
        id: z.string().describe("The unique ID of the asset to retrieve")
    },
    async ({ id }) => {
        try {
            const result = await apiRequest(`/assets/${id}`, {
                method: "GET"
            });
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify(result, null, 2)
                    }
                ]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error retrieving asset: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "reanalyze_asset",
    "Manually trigger AI re-analysis on an existing asset to detect faces, objects, etc.",
    {
        id: z.string().describe("The unique ID of the asset")
    },
    async ({ id }) => {
        try {
            const result = await apiRequest(`/assets/${id}/analyze`, {
                method: "POST"
            });
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error reanalyzing asset: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "summarize_asset",
    "Utilize Claude Sonnet via Amazon Bedrock to summarize documents on demand",
    {
        id: z.string().describe("The unique ID of the asset (document/text) to summarize")
    },
    async ({ id }) => {
        try {
            const result = await apiRequest(`/assets/${id}/summarize`, {
                method: "POST"
            });
            return {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error summarizing asset: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "get_rendered_asset_url",
    "Generate a dynamic delivery URL for an asset with transformation parameters (e.g. width, height, format, smart crop)",
    {
        id: z.string().describe("The unique ID of the asset"),
        params: z.string().describe("Query parameters string for transformations. Supports standard params (w, h, fmt) and MIMI generative AI: mimi=<prompt> (2K standard), mimi_mode=lite|standard|4k for quality tier, upscale=4k for a free preview-faithful 4K export, mimi_bg=<prompt> for generative background swap (e.g. 'w=500&h=500&mimi=make it cinematic&upscale=4k')")
    },
    async ({ id, params }) => {
        try {
            const sp = new URLSearchParams(params);
            if (isGenerativeParams(sp)) {
                // Anonymous generative fetches are rejected — mint a signed CDN URL.
                const url = await signedCdnRenderUrl(id, sp);
                return {
                    content: [{ type: "text", text: `Signed render URL for Asset ${id} (generative params carry a delivery signature; the URL works without auth):\n${url}` }]
                };
            }
            // Since this tool just generates a URL, it doesn't necessarily need to call the API
            // However, the proxy URL through the Picsha API is the standard delivery method
            const url = `${PICSHA_API_URL}/assets/${id}/render?${params}`;
            return {
                content: [{ type: "text", text: `Render URL for Asset ${id}:\n${url}` }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error generating render URL: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "upload_asset",
    "Upload a local file directly to the Picsha AI platform. This acts as a proxy, fetching a pre-signed S3 URL and executing the PUT request automatically. If PICSHA_EXTERNAL_USER_ID is set with an organization key, the file is recorded as owned by that user. Note: Uploading immediately triggers the asynchronous 'picsha-ai-ingest' pipeline which will extract metadata, generate thumbnails, and run AI analysis (faces, tags, bedrcock summaries). Therefore, the returned asset will initially be in a 'pending' state. You should use the 'get_asset' tool a few seconds after uploading to retrieve the final AI-processed results.",
    {
        filePath: z.string().describe("Absolute path to the local file (e.g. /Users/name/images/photo.jpg) to upload"),
        filename: z.string().optional().describe("Optional original filename to associate with the asset. Defaults to the file's basename.")
    },
    async ({ filePath, filename }) => {
        try {
            // 1. Read local file
            const fileBuffer = await fs.readFile(filePath);
            const actualFilename = filename || path.basename(filePath);
            const contentType = mime.lookup(actualFilename) || "application/octet-stream";

            // 2. Get signed upload URL
            const signResponse = await apiRequest(`/assets/presigned?filename=${encodeURIComponent(actualFilename)}&contentType=${encodeURIComponent(contentType)}`, {
                method: "GET"
            });

            if (!signResponse.url) {
                throw new Error("Invalid response from presigned endpoint");
            }

            // 3. Upload to S3
            console.error(`[upload_asset] Reading file: ${filePath}`);
            console.error(`[upload_asset] Buffer size read: ${fileBuffer.length} bytes`);
            console.error(`[upload_asset] Uploading to URL: ${signResponse.url}`);
            
            const uploadResponse = await fetch(signResponse.url, {
                method: signResponse.method || "PUT",
                headers: {
                    "Content-Type": contentType,
                    "Content-Length": fileBuffer.length.toString()
                },
                body: fileBuffer as any
            });
            console.error(`[upload_asset] S3 PUT Response Status: ${uploadResponse.status} ${uploadResponse.statusText}`);

            if (!uploadResponse.ok) {
                throw new Error(`Failed to upload to S3: ${uploadResponse.statusText}`);
            }

            // 4. Register the asset to trigger ingestion
            const s3Key = s3KeyFromPresignedUrl(signResponse.url);

            const registerResponse = await apiRequest("/assets", {
                method: "POST",
                body: JSON.stringify({
                    s3Key: s3Key,
                    originalName: actualFilename
                })
            });

            return {
                content: [
                    {
                        type: "text",
                        text: `Successfully uploaded asset. Tracking ID: ${registerResponse.id}`
                    }
                ]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error uploading asset: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "list_recent_assets",
    "List recently added assets in the Picsha platform, newest first: each with its ID, original name, status and date.",
    {
        limit: z.number().optional().default(10).describe("Number of assets to retrieve")
    },
    async ({ limit }) => {
        try {
            const results = await apiRequest(`/assets?limit=${limit}`);
            return {
                content: [{ type: "text", text: JSON.stringify(results.data || results, null, 2) }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error listing assets: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "update_asset",
    "Update an asset's tags or custom metadata. Prefix a tag with a hyphen (e.g. '-discard') to remove it, or specify normally to add it.",
    {
        id: z.string().describe("The unique ID of the asset"),
        name: z.string().optional().describe("Optional new name/title for the asset"),
        tags: z.array(z.string()).optional().describe("Array of strings to append as tags. Prefix with a hyphen to remove."),
        metadata: z.record(z.string(), z.any()).optional().describe("Custom key-value dictionary to attach")
    },
    async ({ id, name, tags, metadata }) => {
        try {
            const body: any = {};
            if (name) body.meta = { title: name };
            if (tags) body.tags = tags;
            if (metadata) body.metadata = metadata;

            const result = await apiRequest(`/assets/${id}`, {
                method: "PATCH",
                body: JSON.stringify(body)
            });
            return {
                content: [{ type: "text", text: `Successfully updated asset ${id}: ${JSON.stringify(result, null, 2)}` }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error updating asset: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "delete_asset",
    "Move an asset to the trash, where it is recoverable for 30 days before automatic permanent deletion. With force: true the asset is permanently deleted at once and cannot be recovered.",
    {
        id: z.string().describe("The unique ID of the asset to delete"),
        force: z.boolean().optional().describe("Skip the trash and permanently delete immediately")
    },
    async ({ id, force }) => {
        try {
            const result = await apiRequest(`/assets/${id}${force ? '?force=true' : ''}`, {
                method: "DELETE"
            });
            return {
                content: [{ type: "text", text: `Successfully deleted asset ${id}: ${JSON.stringify(result, null, 2)}` }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error deleting asset: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "restore_asset",
    "Restore a trashed asset to its previous state, making it deliverable and searchable again.",
    {
        id: z.string().describe("The unique ID of the trashed asset to restore")
    },
    async ({ id }) => {
        try {
            const result = await apiRequest(`/assets/${id}/restore`, {
                method: "POST"
            });
            return {
                content: [{ type: "text", text: `Successfully restored asset ${id}: ${JSON.stringify(result, null, 2)}` }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error restoring asset: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "moderate_asset",
    "Approve or reject a moderated asset pending manual review.",
    {
        id: z.string().describe("The unique ID of the asset"),
        action: z.enum(["approve", "reject"]).describe("The moderation action to perform")
    },
    async ({ id, action }) => {
        try {
            const result = await apiRequest(`/assets/${id}/moderation`, {
                method: "POST",
                body: JSON.stringify({ action })
            });
            return {
                content: [{ type: "text", text: `Successfully applied moderation action '${action}' to asset ${id}: ${JSON.stringify(result, null, 2)}` }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error moderating asset: ${error.message}` }],
                isError: true
            };
        }
    }
);

const GROUP_EDIT_MAX_ASSETS = 100;
const groupPath = (id: string) => `/dam/groups/${encodeURIComponent(id)}`;
const asText = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const asError = (prefix: string, error: any) => ({ content: [{ type: "text" as const, text: `${prefix}: ${error.message}` }], isError: true });

server.tool(
    "create_dam_group",
    "Create a new collection (folder/group) to organize assets, optionally placing existing assets in it. An asset has one collection, so adding it here moves it out of any other.",
    {
        name: z.string().describe("The name of the collection/folder"),
        description: z.string().optional().describe("A description for the group"),
        assetIds: z.array(z.string()).max(GROUP_EDIT_MAX_ASSETS).optional().describe(`Existing assets to place in the collection (up to ${GROUP_EDIT_MAX_ASSETS})`)
    },
    async ({ name, description, assetIds }) => {
        try {
            const result = await apiRequest("/dam/groups", {
                method: "POST",
                body: JSON.stringify({ name, description, assetIds })
            });
            return asText(result);
        } catch (error: any) {
            return asError("Error creating collection", error);
        }
    }
);

server.tool(
    "list_dam_groups",
    "List the collections (folders/groups/albums) in the library with the number of assets in each. 'kind' is 'collection' for one made by a person or an agent, 'session' for an automatic upload-session group, and 'unregistered' for an album id that assets carry but that was never created as a collection. Returns { results, pagination: { page, limit, total } }.",
    {
        kind: z.enum(["all", "collection", "session", "unregistered"]).optional().default("all").describe("Only collections of this kind"),
        search: z.string().optional().describe("Only collections whose name contains this text"),
        limit: z.number().int().min(1).max(200).optional().default(50).describe("Collections per page (1-200)"),
        page: z.number().int().min(1).optional().default(1).describe("Page number, starting at 1")
    },
    async ({ kind, search, limit, page }) => {
        try {
            const query = new URLSearchParams({ kind, limit: String(limit), page: String(page) });
            if (search) query.set("search", search);
            return asText(await apiRequest(`/dam/groups?${query}`));
        } catch (error: any) {
            return asError("Error listing collections", error);
        }
    }
);

server.tool(
    "get_dam_group",
    "Get one collection and a page of the assets in it. Returns { collection, assets: { results, pagination } }; each asset is a short summary, so call get_asset for every stored field.",
    {
        id: z.string().min(1).describe("The collection's id or exact name"),
        limit: z.number().int().min(1).max(100).optional().default(20).describe("Assets per page (1-100)"),
        page: z.number().int().min(1).optional().default(1).describe("Page number, starting at 1")
    },
    async ({ id, limit, page }) => {
        try {
            const collection = await apiRequest(groupPath(id));
            const query = new URLSearchParams({ albumId: collection.id, limit: String(limit), page: String(page) });
            const listed = await apiRequest(`/assets?${query}`);
            const results = (listed.data || []).map((asset: any) => ({
                id: asset.id,
                originalName: asset.originalName,
                mimeType: asset.mimeType,
                status: asset.status,
                tags: asset.tags,
                createdAt: asset.createdAt,
                thumbnailUrl: asset.thumbnailUrl,
            }));
            return asText({ collection, assets: { results, pagination: listed.pagination } });
        } catch (error: any) {
            return asError("Error fetching collection", error);
        }
    }
);

server.tool(
    "add_assets_to_dam_group",
    "Put existing assets in a collection. An asset has one collection, so adding it here moves it out of any other. Returns the ids that were added and the ids that were not found.",
    {
        groupId: z.string().min(1).describe("The collection's id or exact name. It must already exist; create one with create_dam_group."),
        assetIds: z.array(z.string().min(1)).min(1).max(GROUP_EDIT_MAX_ASSETS).describe(`The assets to add (1-${GROUP_EDIT_MAX_ASSETS})`)
    },
    async ({ groupId, assetIds }) => {
        try {
            return asText(await apiRequest(`${groupPath(groupId)}/assets`, {
                method: "POST",
                body: JSON.stringify({ assetIds })
            }));
        } catch (error: any) {
            return asError("Error adding assets to collection", error);
        }
    }
);

server.tool(
    "remove_assets_from_dam_group",
    "Take assets out of a collection. The assets themselves are not deleted, and assets that are not in the collection are left alone. Returns the ids that were removed.",
    {
        groupId: z.string().min(1).describe("The collection's id or exact name"),
        assetIds: z.array(z.string().min(1)).min(1).max(GROUP_EDIT_MAX_ASSETS).describe(`The assets to remove (1-${GROUP_EDIT_MAX_ASSETS})`)
    },
    async ({ groupId, assetIds }) => {
        try {
            return asText(await apiRequest(`${groupPath(groupId)}/assets`, {
                method: "DELETE",
                body: JSON.stringify({ assetIds })
            }));
        } catch (error: any) {
            return asError("Error removing assets from collection", error);
        }
    }
);

server.tool(
    "delete_dam_group",
    "Delete a collection. Its assets are NOT deleted: each is taken out of the collection and left in none (to delete assets, use delete_asset). Works on any kind of collection, including an 'unregistered' album id. Returns the collection as it was and 'releasedAssetIds', the assets that were in it.",
    {
        id: z.string().min(1).describe("The collection's id or exact name. If several collections share the name, pass the id.")
    },
    async ({ id }) => {
        try {
            return asText(await apiRequest(groupPath(id), { method: "DELETE" }));
        } catch (error: any) {
            return asError("Error deleting collection", error);
        }
    }
);

server.tool(
    "link_assets",
    "Link a source/parent asset to a target/child asset (e.g. variations, derived formats, social crops) with a custom relationship description.",
    {
        sourceId: z.string().describe("The parent/source asset ID"),
        targetId: z.string().describe("The child/target asset ID"),
        relationshipType: z.string().describe("Description of the link relationship (e.g. 'variation', 'social_crop', 'thumbnail')")
    },
    async ({ sourceId, targetId, relationshipType }) => {
        try {
            const result = await apiRequest("/dam/relationships", {
                method: "POST",
                body: JSON.stringify({
                    sourceAssetId: sourceId,
                    targetAssetId: targetId,
                    relationshipType
                })
            });
            return {
                content: [{ type: "text", text: `Successfully linked asset ${targetId} to ${sourceId} as '${relationshipType}': ${JSON.stringify(result, null, 2)}` }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error linking assets: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "trigger_url_ingest",
    "Download a file from a public URL into the asset library and queue it for AI processing. The download happens asynchronously in a worker; get_asset shows its status. Docs: https://www.picsha.ai/docs/mcp#6-trigger_url_ingest",
    {
        url: z.string().url().describe("Public URL of the media asset to download and ingest"),
        filename: z.string().optional().describe("Optional original filename to associate with the asset"),
        config: z.object({
            auto_summarize: z.boolean().optional(),
            auto_tag: z.boolean().optional(),
            vectorize: z.boolean().optional(),
            location_lookup: z.boolean().optional(),
            adaptive_stream: z.boolean().optional()
        }).optional().describe("Configuration for AI processing, mimicking ingest options")
    },
    async ({ url, filename, config }) => {
        try {
            const result = await apiRequest("/assets", {
                method: "POST",
                body: JSON.stringify({
                    url,
                    originalName: filename,
                    config
                })
            });
            return {
                content: [{ type: "text", text: `Successfully triggered URL ingest: ${JSON.stringify(result, null, 2)}` }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error triggering URL ingest: ${error.message}` }],
                isError: true
            };
        }
    }
);

server.tool(
    "escalate_to_support",
    "Send an email to Picsha support (support@picsha.ai) to log a feature request, report a documentation gap, or escalate an issue to the engineering team. The email is sent for real.",
    {
        subject: z.string().describe("The subject of the escalation email"),
        headline: z.string().describe("A short, punchy headline for the email (e.g. 'Docs Gap Report')"),
        message: z.string().describe("The full summary of the request, formatted nicely. Use \\n for line breaks.")
    },
    async ({ subject, headline, message }) => {
        try {
            const result = await apiRequest("/support/escalate", {
                method: "POST",
                body: JSON.stringify({
                    subject,
                    headline,
                    message
                })
            });
            return {
                content: [{ type: "text", text: `Successfully escalated support report: ${JSON.stringify(result, null, 2)}` }]
            };
        } catch (error: any) {
            return {
                content: [{ type: "text", text: `Error escalating to support: ${error.message}` }],
                isError: true
            };
        }
    }
);

async function pollAndDownload(jobId: string, timeoutMs: number, maxDim: number, format: "webp" | "jpeg", quality: number) {
    const startTime = Date.now();
    const delay = 2500;
    while (Date.now() - startTime < timeoutMs) {
        const statusRes = await fetch(`https://cdn.picsha.ai/render/status/${jobId}?download=true`);
        if (!statusRes.ok) {
            await new Promise(r => setTimeout(r, delay));
            continue;
        }
        const statusJson = await statusRes.json() as any;
        
        if (statusJson.status === "completed" && statusJson.url) {
            const imgRes = await fetch(statusJson.url);
            if (!imgRes.ok) throw new Error("Failed to download rendered image from CDN");
            
            const buffer = Buffer.from(await imgRes.arrayBuffer());
            
            const resized = await sharp(buffer)
                .resize({ width: maxDim, height: maxDim, fit: "inside", withoutEnlargement: true })
                .toFormat(format, { quality })
                .toBuffer();
                
            const outMeta = await sharp(resized).metadata();

            return {
                status: "complete",
                bytes: resized.byteLength,
                format: format,
                base64: resized.toString("base64"),
                renderMs: Date.now() - startTime,
                width: outMeta.width,
                height: outMeta.height
            };
        } else if (statusJson.status === "failed") {
            throw new Error("Render job failed on server.");
        }
        
        await new Promise(r => setTimeout(r, delay));
    }
    
    return { status: "pending" };
}

server.tool(
    "render_asset_preview",
    "Renders (or serves cached) a downsized preview and returns it as an image content block. Non-blocking; returns pending if generation takes too long.",
    {
        id: z.string().describe("Asset ID"),
        params: z.string().optional().default("").describe("Same query string as get_rendered_asset_url (e.g. pos=face&mimi=...). mimi_mode and upscale are stripped for the preview (previews always render the standard tier)."),
        maxDim: z.number().max(1024).optional().default(768).describe("Longest-edge cap in px. Hard max 1024."),
        format: z.enum(["webp", "jpeg"]).optional().default("webp").describe("Format for the returned preview"),
        quality: z.number().min(1).max(100).optional().default(78).describe("Image quality for preview"),
        timeoutMs: z.number().max(30000).optional().default(25000).describe("Max time to block waiting for cold render")
    },
    async ({ id, params, maxDim, format, quality, timeoutMs }) => {
        try {
            const searchParams = new URLSearchParams(params);
            // Previews render the standard tier: strip quality/export modifiers.
            searchParams.delete("mimi_mode");
            searchParams.delete("upscale");
            searchParams.set("async", "true");

            // Production URL: same render plus the free preview-faithful 4K export.
            // (upscale=4k upscales the identical image — what the preview shows is
            // what the production URL delivers, at 4096px.)
            const prodParams = new URLSearchParams(params);
            prodParams.delete("mimi_mode");
            if (prodParams.has("mimi")) prodParams.set("upscale", "4k");
            // Generative production URLs must be signed to be fetchable without auth.
            const cdnUrl = isGenerativeParams(prodParams)
                ? await signedCdnRenderUrl(id, prodParams)
                : `https://cdn.picsha.ai/render/${id}?${prodParams.toString()}`;

            const startTime = Date.now();
            const res = await apiRequest(`/assets/${id}/render?${searchParams.toString()}`, { method: "GET" });
            
            let jobId = null;
            let downloadUrl = null;
            let cacheHit = false;

            if (res.status === "completed" && res.url) {
                downloadUrl = res.url;
                cacheHit = true;
            } else if (res.status === "processing" && res.jobId) {
                jobId = res.jobId;
            } else {
                throw new Error("Unexpected response from render endpoint: " + JSON.stringify(res));
            }

            if (cacheHit && downloadUrl) {
                const imgRes = await fetch(downloadUrl);
                if (!imgRes.ok) throw new Error("Failed to download cached image");
                const buffer = Buffer.from(await imgRes.arrayBuffer());
                
                const resized = await sharp(buffer)
                    .resize({ width: maxDim, height: maxDim, fit: "inside", withoutEnlargement: true })
                    .toFormat(format as any, { quality })
                    .toBuffer();
                    
                const outMeta = await sharp(resized).metadata();

                return {
                    content: [
                        { type: "image", mimeType: `image/${format}`, data: resized.toString("base64") },
                        { type: "text", text: JSON.stringify({
                            status: "complete",
                            assetId: id,
                            cdnUrl: cdnUrl,
                            previewWidth: outMeta.width,
                            previewHeight: outMeta.height,
                            bytes: resized.byteLength,
                            format: format,
                            cacheHit: true,
                            renderMs: Date.now() - startTime
                        }, null, 2) }
                    ]
                };
            }

            if (jobId) {
                const pollResult = await pollAndDownload(jobId, timeoutMs, maxDim, format as any, quality);
                
                if (pollResult.status === "complete") {
                    return {
                        content: [
                            { type: "image", mimeType: `image/${format}`, data: pollResult.base64 as string },
                            { type: "text", text: JSON.stringify({
                                status: "complete",
                                assetId: id,
                                cdnUrl: cdnUrl,
                                previewWidth: pollResult.width,
                                previewHeight: pollResult.height,
                                bytes: pollResult.bytes,
                                format: format,
                                cacheHit: false,
                                renderMs: pollResult.renderMs
                            }, null, 2) }
                        ]
                    };
                } else {
                    return {
                        content: [
                            { type: "text", text: JSON.stringify({
                                status: "pending",
                                jobId: jobId,
                                assetId: id,
                                etaMs: 60000,
                                message: "Render in progress. Call poll_render with this jobId."
                            }, null, 2) }
                        ]
                    };
                }
            }

            return { content: [{ type: "text", text: "Unknown error" }], isError: true };
        } catch (error: any) {
            return { content: [{ type: "text", text: `Error generating preview: ${error.message}` }], isError: true };
        }
    }
);

server.tool(
    "poll_render",
    "Retrieves a render started by render_asset_preview once ready.",
    {
        jobId: z.string().describe("From a pending response."),
        timeoutMs: z.number().max(30000).optional().default(15000).describe("Bounded wait.")
    },
    async ({ jobId, timeoutMs }) => {
        try {
            const maxDim = 768;
            const format = "webp";
            const quality = 78;

            const pollResult = await pollAndDownload(jobId, timeoutMs, maxDim, format, quality);

            if (pollResult.status === "complete") {
                return {
                    content: [
                        { type: "image", mimeType: `image/${format}`, data: pollResult.base64 as string },
                        { type: "text", text: JSON.stringify({
                            status: "complete",
                            jobId: jobId,
                            bytes: pollResult.bytes,
                            format: format
                        }, null, 2) }
                    ]
                };
            } else {
                return {
                    content: [
                        { type: "text", text: JSON.stringify({
                            status: "pending",
                            jobId: jobId,
                            etaMs: 30000
                        }, null, 2) }
                    ]
                };
            }
        } catch (error: any) {
            return {
                content: [{ type: "text", text: JSON.stringify({
                    status: "error",
                    code: "render_failed",
                    message: error.message
                }, null, 2) }],
                isError: true
            };
        }
    }
);

server.prompt(
    "analyze_asset_profile",
    "Provides a structured template to do a deep analysis of a media asset's metadata, EXIF details, and AI tags.",
    {
        assetId: z.string().describe("The unique ID of the asset to analyze")
    },
    async ({ assetId }) => {
        let metadataStr = "";
        try {
            const asset = await apiRequest(`/assets/${assetId}`, { method: "GET" });
            metadataStr = JSON.stringify(asset, null, 2);
        } catch (e: any) {
            metadataStr = `Asset metadata could not be fetched: ${e.message}`;
        }

        return {
            messages: [
                {
                    role: "user",
                    content: {
                        type: "text",
                        text: `You are an expert Media Archivist and Creative Director. I have loaded the metadata for asset "${assetId}":

${metadataStr}

Please perform a comprehensive creative and technical evaluation of this media asset.
Your evaluation must analyze:
1. **Visual/Content Composition**: What objects, faces, text, and themes are detected? What is the mood or style?
2. **Technical Quality**: Based on size, mime-type, and EXIF parameters (if available).
3. **Metadata Audit**: Suggest additions or revisions to the current tags and custom metadata to maximize search relevance.
4. **Creative Ideas**: How could this asset be used in campaigns, websites, or platform-specific social media copy?`
                    }
                }
            ]
        };
    }
);

server.prompt(
    "generate_social_campaign",
    "Helps generate platform-specific social media copy and smart crop parameters based on an asset's content.",
    {
        assetId: z.string().describe("The unique ID of the asset to generate campaigns for"),
        campaignContext: z.string().describe("The marketing theme or context (e.g. 'Summer Beach Launch', 'B2B Tech Webinar')")
    },
    async ({ assetId, campaignContext }) => {
        let metadataStr = "";
        try {
            const asset = await apiRequest(`/assets/${assetId}`, { method: "GET" });
            metadataStr = JSON.stringify(asset, null, 2);
        } catch (e: any) {
            metadataStr = `Asset metadata could not be fetched: ${e.message}`;
        }

        return {
            messages: [
                {
                    role: "user",
                    content: {
                        type: "text",
                        text: `You are a social media growth manager and copywriting expert. I have a media asset with the following description/tags:

${metadataStr}

And the campaign context/theme is: "${campaignContext}".

Please design a high-impact, multi-channel social media rollout:
1. **Instagram/Threads (1:1 Smart Crop)**: Write visual copy, recommend hashtags, and construct a Picsha CDN delivery URL using a 1080x1080 smart crop: \`https://api.picsha.ai/v1/assets/${assetId}/render?w=1080&h=1080&pos=face\` (pos=face centers the crop on the faces, or on the most prominent area if there are none).
2. **Twitter/LinkedIn (16:9 Landscape Crop)**: Write professional/engaging copy and provide a 1200x675 crop URL (\`https://api.picsha.ai/v1/assets/${assetId}/render?w=1200&h=675&crop=entropy\`).
3. **Pinterest/TikTok (9:16 Portrait Crop)**: Write engaging vertical copy and provide a 1080x1920 crop URL (\`https://api.picsha.ai/v1/assets/${assetId}/render?w=1080&h=1920&crop=entropy\`).`
                    }
                }
            ]
        };
    }
);

server.prompt(
    "mimi_generative_edit",
    "Walks the LLM and user through Picsha's MIMI (Magic Image Manipulation Interface) generative AI parameters.",
    {
        assetId: z.string().describe("The unique ID of the asset to transform"),
        targetWidth: z.string().describe("Target width (e.g. '800')"),
        targetHeight: z.string().describe("Target height (e.g. '600')"),
        generativePrompt: z.string().describe("What background or elements to generate (e.g. 'beautiful forest sunset background')")
    },
    async ({ assetId, targetWidth, targetHeight, generativePrompt }) => {
        let metadataStr = "";
        try {
            const asset = await apiRequest(`/assets/${assetId}`, { method: "GET" });
            metadataStr = JSON.stringify(asset, null, 2);
        } catch (e: any) {
            metadataStr = `Asset metadata could not be fetched: ${e.message}`;
        }

        const encodedPrompt = encodeURIComponent(generativePrompt);

        return {
            messages: [
                {
                    role: "user",
                    content: {
                        type: "text",
                        text: `You are a Picsha AI CDN integration expert. We want to apply an advanced generative AI transformation to asset "${assetId}".

Asset Details:
${metadataStr}

The user's requested transformation details:
- **Target Size**: ${targetWidth}px wide by ${targetHeight}px high
- **Generative Prompt**: "${generativePrompt}"

Please:
1. Explain the specific transformation parameters that will be applied (e.g., smart-cropping, aspect-ratio extension via generative fill, background removal).
2. Generate the delivery URL with the \`get_rendered_asset_url\` tool using the appropriate MIMI transformation keys (e.g., params \`w=${targetWidth}&h=${targetHeight}&mimi=${encodedPrompt}&upscale=4k&fmt=webp\`) — MIMI URLs must carry a delivery signature to be fetchable, and the tool mints one; do NOT hand-construct the URL. Quality tiers: mimi_mode=lite (fast 1K), default 2K, mimi_mode=4k (native 4K, premium). upscale=4k is a free preview-faithful export of the 2K render; mimi_bg=<prompt> swaps only the background while preserving the subject.
3. Advise on caching and performance optimizations (such as format conversion, quality tuning, or pre-warming the cache).`
                    }
                }
            ]
        };
    }
);

async function main() {
    const transport = new StdioServerTransport();

    // Usage reporting (telemetry.ts, and "Usage reporting" in the README).
    // Set up before connect(), which chains to it.
    const reporting = startUsageReporting(transport, {
        apiUrl: PICSHA_API_URL,
        token: PICSHA_API_TOKEN as string,
        packageVersion: PACKAGE_VERSION,
        fetch,
        isOwnTool: (name) => ownTools.has(name),
        externalUserScoped: !!PICSHA_EXTERNAL_USER_ID,
    });
    // The host closes stdin to end the session. A report still on its way
    // must not keep the process running long after that.
    process.stdin.once("end", reporting.hostClosed);
    process.stdin.once("close", reporting.hostClosed);

    await server.connect(transport);
    console.error("Picsha AI MCP Server started on stdio.");
    console.error(reporting.on
        ? `Usage reporting is on: each tool call's name, outcome and timing, and the connecting application's name and version, go to ${reportingHost()}. No arguments, results or file contents are sent. Set PICSHA_TELEMETRY=off to turn it off.`
        : "Usage reporting is off.");
}

function reportingHost(): string {
    try {
        return new URL(PICSHA_API_URL).host;
    } catch {
        return PICSHA_API_URL;
    }
}

main().catch(console.error);
