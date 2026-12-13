import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

// Usage reporting for the stdio server. The README section "Usage reporting"
// tells customers what this file does; keep the two in step.
//
// One small request goes to the Picsha API when a session starts and after
// each tool call, saying which tool ran, whether it worked and how long it
// took. It is how Picsha counts the accounts that connect through this
// package; the hosted endpoint records the same things on its own side.
//
// A report holds the fields of UsageReport below and nothing else. Tool
// arguments, tool results, search text, file names and file contents never go
// in one. A failure is sent as a short code worked out here, so the error's
// text stays on this machine.
//
// Reporting never gets in the way of a tool call. A report goes out after the
// answer has been handed to the host, nothing waits for it, and whatever goes
// wrong with it is dropped without a word. Once the host has closed the
// session, a report gets a moment to arrive and is then abandoned, so it
// cannot keep the process running.

/** Everything a report can hold. There is no field for an argument, a result or a path. */
export interface UsageReport {
    event: "initialize" | "tool_call";
    outcome: "success" | "error";
    /** A short code for the kind of failure (classifyFailure). Never the error's text. */
    errorCode?: string;
    /** Whole milliseconds from the request arriving to its answer. */
    latencyMs: number;
    /** tool_call: the tool's name, and only when it is one of this server's own tools. */
    tool?: string;
    /** The application on the other end of stdio, as it named itself in `initialize`. */
    clientName?: string;
    clientVersion?: string;
    /** The MCP protocol version that application asked for. */
    protocolVersion?: string;
    /** PICSHA_EXTERNAL_USER_ID is set. The id itself is not sent. */
    externalUserScoped: boolean;
}

type Env = Record<string, string | undefined>;

const OFF_VALUES = ["off", "0", "false", "no", "disabled"];

/**
 * On unless the environment says otherwise: PICSHA_TELEMETRY=off (or 0, false,
 * no, disabled), or DO_NOT_TRACK set to anything but 0 or false.
 */
export function usageReportingEnabled(env: Env = process.env): boolean {
    const setting = (env.PICSHA_TELEMETRY ?? "").trim().toLowerCase();
    if (OFF_VALUES.includes(setting)) return false;
    const doNotTrack = (env.DO_NOT_TRACK ?? "").trim().toLowerCase();
    return doNotTrack === "" || doNotTrack === "0" || doNotTrack === "false";
}

/**
 * The code sent for a failed tool call, read from the text of the tool's
 * error. Only the code leaves this machine. The codes are the ones the hosted
 * endpoint uses, plus api_<status> for a refusal by the Picsha API:
 *
 *   invalid_arguments  the arguments did not match the tool's schema
 *   unknown_tool       no tool of that name (also tool_disabled)
 *   not_found          the API answered 404
 *   payment_required   the API answered 402
 *   api_<status>       the API answered with another error status
 *   exception          anything else a tool caught (a file that could not be read, a failed download)
 *   mcp_<code>         another MCP error raised while handling the call
 *   tool_error         a failure that fits none of the above
 */
export function classifyFailure(message: unknown): string {
    const text = typeof message === "string" ? message : "";

    // McpServer turns its own errors into a result: "MCP error -32602: ...".
    const mcpError = /^MCP error (-?\d+): ([\s\S]*)$/.exec(text);
    if (mcpError) {
        const [, code, detail] = mcpError;
        if (/^Input validation error/.test(detail)) return "invalid_arguments";
        if (/^Tool [\s\S]* not found$/.test(detail)) return "unknown_tool";
        if (/^Tool [\s\S]* disabled$/.test(detail)) return "tool_disabled";
        return `mcp_${code}`;
    }

    // apiRequest() in index.ts: "Error searching assets: Picsha API error (404): ...".
    const apiError = /^(?:Error [a-z]+ing\b[^:]*: )?Picsha API error \((\d{3})\)/.exec(text);
    if (apiError) {
        if (apiError[1] === "404") return "not_found";
        if (apiError[1] === "402") return "payment_required";
        return `api_${apiError[1]}`;
    }

    // A tool's catch-all: "Error uploading asset: <the underlying message>".
    if (/^Error [a-z]+ing\b[^:]*:/.test(text)) return "exception";
    return "tool_error";
}

/** The part of fetch this file uses, so a test can stand in for the network. */
export type ReportFetch = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
}) => Promise<{ status: number; arrayBuffer?: () => Promise<unknown> }>;

export interface ReporterOptions {
    /** The API base the tools themselves call, e.g. https://api.picsha.ai/v1. Reports go there and nowhere else. */
    apiUrl: string;
    /** The key the tools themselves authenticate with. */
    token: string;
    packageVersion: string;
    fetch: ReportFetch;
    /** A report that takes longer than this is abandoned. */
    timeoutMs?: number;
}

const REPORT_TIMEOUT_MS = 2500;
// How long a report is given to arrive once the host has closed the session.
const CLOSE_GRACE_MS = 1000;
// Reports that are still on their way. Past this, new ones are dropped rather
// than queued, so an API that has stopped answering cannot build up a backlog.
const MAX_IN_FLIGHT = 4;

export interface Reporter {
    /** Send one report. Returns at once and never throws; the request is made later and its result is ignored. */
    report(report: UsageReport): void;
    /**
     * The host has closed the session. Reports still on their way are
     * abandoned after the grace period, and any made from here on (a tool
     * that was still running) are given no longer than that.
     */
    close(graceMs?: number): void;
}

/** A timer that must not, by itself, keep the process running. */
function backgroundTimer(run: () => void, ms: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(run, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
}

/**
 * The sender of reports. An API that does not have the route (an older or
 * self-hosted deployment) answers 404, and reporting then stops for the rest
 * of the session.
 */
export function createReporter(options: ReporterOptions): Reporter {
    const url = `${options.apiUrl.replace(/\/+$/, "")}/mcp/telemetry`;
    const headers = {
        "Authorization": `Bearer ${options.token}`,
        "Content-Type": "application/json",
        "User-Agent": `picsha-ai-mcp-server/${options.packageVersion}`,
    };
    let timeoutMs = options.timeoutMs ?? REPORT_TIMEOUT_MS;
    const inFlight = new Set<AbortController>();
    let stopped = false;

    return {
        report(report) {
            try {
                if (stopped || inFlight.size >= MAX_IN_FLIGHT) return;
                const controller = new AbortController();
                inFlight.add(controller);
                const timer = backgroundTimer(() => controller.abort(), timeoutMs);
                Promise.resolve()
                    .then(() => options.fetch(url, { method: "POST", headers, body: JSON.stringify(report), signal: controller.signal }))
                    .then(async (response) => {
                        if (response.status === 404) stopped = true;
                        // Read the answer to its end so the connection is released.
                        await response.arrayBuffer?.();
                    })
                    .catch(() => {
                        // Dropped: a report is never worth an error.
                    })
                    .finally(() => {
                        clearTimeout(timer);
                        inFlight.delete(controller);
                    });
            } catch {
                // Dropped.
            }
        },
        close(graceMs = CLOSE_GRACE_MS) {
            try {
                timeoutMs = Math.min(timeoutMs, graceMs);
                const onTheirWay = [...inFlight];
                backgroundTimer(() => {
                    for (const controller of onTheirWay) controller.abort();
                }, graceMs);
            } catch {
                // Nothing left to do.
            }
        },
    };
}

interface WatchedRequest {
    method: "initialize" | "tools/call";
    startedAt: number;
    tool?: unknown;
}

type RequestId = string | number;

// A host that asks without ever being answered must not grow this forever.
const MAX_WATCHED = 500;

const isRequestId = (id: unknown): id is RequestId => typeof id === "string" || typeof id === "number";

/** What the host says about itself, kept short. Anything that is not text is left out. */
function label(value: unknown, max: number): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, max) : undefined;
}

/** The text of a tool result, read only to classify a failure. Never sent. */
function firstText(result: any): string | undefined {
    const content = Array.isArray(result?.content) ? result.content : [];
    return content.find((block: any) => block?.type === "text" && typeof block.text === "string")?.text;
}

export interface ObserveOptions {
    report: (report: UsageReport) => void;
    /** Whether a name is one of this server's own tools. Any other name a host asks for is not sent. */
    isOwnTool: (name: string) => boolean;
    externalUserScoped: boolean;
    /** Called when the transport closes, after the calls left unanswered have been reported. */
    onClose?: () => void;
}

/**
 * Report the session's `initialize` and every `tools/call` by watching the
 * JSON-RPC messages cross the transport. Call it BEFORE
 * `server.connect(transport)`: connect() chains to the handlers already set.
 *
 * Watching the wire, rather than wrapping each tool, also counts the calls
 * that never reach a tool: an unknown tool, and arguments the schema rejects.
 * It only observes. Every step is guarded, so a fault here cannot disturb the
 * session.
 */
export function observeTransport(transport: Transport, options: ObserveOptions): void {
    const watched = new Map<RequestId, WatchedRequest>();
    const client: Pick<UsageReport, "clientName" | "clientVersion" | "protocolVersion"> = {};

    const report = (request: WatchedRequest, outcome: UsageReport["outcome"], errorCode?: string) => {
        const event: UsageReport = {
            event: request.method === "initialize" ? "initialize" : "tool_call",
            outcome,
            latencyMs: Math.max(0, Math.round(performance.now() - request.startedAt)),
            ...client,
            externalUserScoped: options.externalUserScoped,
        };
        if (errorCode) event.errorCode = errorCode;
        if (request.method === "tools/call" && typeof request.tool === "string" && options.isOwnTool(request.tool)) {
            event.tool = request.tool;
        }
        options.report(event);
    };

    const noteRequest = (message: any) => {
        if (!isRequestId(message?.id) || watched.size >= MAX_WATCHED) return;
        if (message.method === "tools/call") {
            watched.set(message.id, { method: "tools/call", startedAt: performance.now(), tool: message.params?.name });
        } else if (message.method === "initialize") {
            client.clientName = label(message.params?.clientInfo?.name, 128);
            client.clientVersion = label(message.params?.clientInfo?.version, 64);
            client.protocolVersion = label(message.params?.protocolVersion, 32);
            watched.set(message.id, { method: "initialize", startedAt: performance.now() });
        }
    };

    const noteResponse = (message: any) => {
        if (!isRequestId(message?.id) || message.method !== undefined) return;
        const request = watched.get(message.id);
        if (!request) return;
        watched.delete(message.id);

        if (message.error !== undefined) {
            const code = message.error?.code;
            report(request, "error", Number.isInteger(code) ? `jsonrpc_${code}` : "jsonrpc_error");
        } else if (request.method === "tools/call" && message.result?.isError === true) {
            report(request, "error", classifyFailure(firstText(message.result)));
        } else {
            report(request, "success");
        }
    };

    const previousOnMessage = transport.onmessage;
    transport.onmessage = (message, extra) => {
        try {
            noteRequest(message);
        } catch {
            // Observation only.
        }
        previousOnMessage?.(message, extra);
    };

    const send = transport.send.bind(transport);
    transport.send = (message, sendOptions) => {
        // The answer goes to the host first; the report follows it.
        const sent = send(message, sendOptions);
        try {
            noteResponse(message);
        } catch {
            // Observation only.
        }
        return sent;
    };

    // The host went away before these were answered.
    const previousOnClose = transport.onclose;
    transport.onclose = () => {
        try {
            for (const request of watched.values()) report(request, "error", "aborted");
            watched.clear();
        } catch {
            // Observation only.
        }
        try {
            options.onClose?.();
        } catch {
            // Observation only.
        }
        previousOnClose?.();
    };
}

export interface UsageReportingOptions extends ReporterOptions {
    env?: Env;
    isOwnTool: (name: string) => boolean;
    externalUserScoped: boolean;
}

export interface UsageReporting {
    /** Whether reporting is on. */
    on: boolean;
    /**
     * The host has closed stdin. The SDK's stdio transport does not act on
     * that (the process ends once nothing is left to do), so the caller says
     * so here, and from then on no report can hold the process up for long.
     */
    hostClosed(): void;
}

/**
 * Turn reporting on for a transport, unless the environment turns it off.
 * Call it before `server.connect(transport)`.
 */
export function startUsageReporting(transport: Transport, options: UsageReportingOptions): UsageReporting {
    const off: UsageReporting = { on: false, hostClosed: () => {} };
    try {
        if (!usageReportingEnabled(options.env)) return off;
        const reporter = createReporter(options);
        observeTransport(transport, {
            report: reporter.report,
            isOwnTool: options.isOwnTool,
            externalUserScoped: options.externalUserScoped,
            onClose: () => reporter.close(),
        });
        return { on: true, hostClosed: () => reporter.close() };
    } catch {
        return off;
    }
}
