import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

const PROVIDER = "claude-code";

type Json = Record<string, any>;

type ActiveTextBlock = {
  claudeIndex: number;
  piIndex: number;
};

function textFromPiContent(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "image") return "[image omitted: Claude Code stream backend currently receives text only]";
      return JSON.stringify(block);
    })
    .join("\n");
}

function formatPiTranscript(context: Context): string {
  const out: string[] = [];
  if (context.systemPrompt?.trim()) {
    out.push(`<pi-system-instructions>\n${context.systemPrompt}\n</pi-system-instructions>`);
  }

  for (const msg of context.messages as any[]) {
    if (msg.role === "user") {
      out.push(`<user>\n${textFromPiContent(msg.content)}\n</user>`);
    } else if (msg.role === "assistant") {
      const text = (msg.content ?? [])
        .map((block: any) => {
          if (block.type === "text") return block.text;
          if (block.type === "thinking") return "[assistant thinking omitted]";
          if (block.type === "toolCall") return `[pi tool call: ${block.name} ${JSON.stringify(block.arguments)}]`;
          return JSON.stringify(block);
        })
        .join("\n")
        .trim();
      if (text) out.push(`<assistant>\n${text}\n</assistant>`);
    } else if (msg.role === "toolResult") {
      out.push(`<pi-tool-result tool=${JSON.stringify(msg.toolName ?? "tool")}>\n${textFromPiContent(msg.content)}\n</pi-tool-result>`);
    }
  }

  return out.join("\n\n");
}

function buildPrompt(context: Context): string {
  return `You are Claude Code running as a backend provider for Pi.\n\nUse Claude Code normally, including your own tools when useful. Return the assistant response for the latest user request. Do not mention this wrapper unless directly asked.\n\nPi conversation transcript follows. Continue from the latest user request.\n\n${formatPiTranscript(context)}`;
}

function modelArg(modelId: string): string | undefined {
  if (modelId === "default") return undefined;
  if (modelId === "sonnet") return "sonnet";
  if (modelId === "opus") return "opus";
  return modelId;
}

function mapStopReason(reason: string | undefined): "stop" | "length" | "toolUse" | "error" {
  if (!reason) return "stop";
  if (reason === "end_turn" || reason === "stop_sequence") return "stop";
  if (reason === "max_tokens") return "length";
  if (reason === "tool_use") return "toolUse";
  return "stop";
}

function updateUsage(output: AssistantMessage, usage: any, totalCostUsd?: number) {
  if (!usage) return;
  output.usage.input = usage.input_tokens ?? usage.inputTokens ?? output.usage.input;
  output.usage.output = usage.output_tokens ?? usage.outputTokens ?? output.usage.output;
  output.usage.cacheRead = usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? output.usage.cacheRead;
  output.usage.cacheWrite = usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens ?? output.usage.cacheWrite;
  output.usage.totalTokens = output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
  if (typeof totalCostUsd === "number") {
    output.usage.cost.total = totalCostUsd;
  }
}

function killProcess(child: { killed: boolean; kill(signal?: NodeJS.Signals): boolean }) {
  if (child.killed) return;
  child.kill("SIGTERM");
  setTimeout(() => {
    if (!child.killed) child.kill("SIGKILL");
  }, 1500).unref?.();
}

function claudeCodeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };

  // Safety: never let this provider fall back to direct Anthropic/API-key billing.
  // Claude Code subscription auth should come from the user's Claude Code login/keychain.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_CUSTOM_HEADERS;
  delete env.CLAUDE_CODE_API_KEY_HELPER_TTL_MS;

  return env;
}

function runCommand(cmd: string, args: string[], timeoutMs = 15_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: claudeCodeEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => killProcess(child), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 0, stdout, stderr });
    });
  });
}

function assertSafeInit(event: Json) {
  if (event.subtype !== "init") return;
  if (event.apiKeySource && event.apiKeySource !== "none") {
    throw new Error(
      `Claude Code reported apiKeySource=${JSON.stringify(event.apiKeySource)}. Refusing to run because this may use API/extra-usage billing instead of subscription auth.`,
    );
  }
}

function assertNoOverage(event: Json) {
  if (event.type !== "rate_limit_event") return;
  const info = event.rate_limit_info ?? {};
  if (info.isUsingOverage === true) {
    throw new Error("Claude Code reports isUsingOverage=true. Refusing to continue to avoid extra usage billing.");
  }
}

function spawnClaudeCode(args: string[], cwd: string): ChildProcessWithoutNullStreams {
  // The bash wrapper runs a watchdog so Claude Code is killed if the parent Pi
  // process dies unexpectedly (e.g. terminal closed, external kill). Without
  // this, long-running Claude Code tool calls can become orphan processes.
  const script = `
parent=$PPID
target=$$
(
  while kill -0 "$parent" 2>/dev/null; do sleep 1; done
  kill -TERM "$target" 2>/dev/null
  sleep 2
  kill -KILL "$target" 2>/dev/null
) >/dev/null 2>&1 &
exec "$@"
`;

  return spawn("/bin/bash", ["-lc", script, "claude-code-provider", "claude", ...args], {
    cwd,
    env: claudeCodeEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function streamClaudeCode(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();

  (async () => {
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };

    let child: ChildProcessWithoutNullStreams | undefined;
    const textBlocks = new Map<number, ActiveTextBlock>();
    let finalResultText: string | undefined;
    let stderrTail = "";

    try {
      const args = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--replay-user-messages",
        "--permission-mode",
        process.env.PI_CLAUDE_CODE_PERMISSION_MODE || "bypassPermissions",
      ];
      const selectedModel = modelArg(model.id);
      if (selectedModel) args.push("--model", selectedModel);

      child = spawnClaudeCode(args, (context as any).cwd ?? process.cwd());

      const abort = () => child && killProcess(child);
      options?.signal?.addEventListener("abort", abort, { once: true });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-4000);
      });

      stream.push({ type: "start", partial: output });

      const rl = createInterface({ input: child.stdout });
      const done = new Promise<void>((resolve, reject) => {
        child!.once("error", reject);
        child!.once("close", (code) => {
          if (code && finalResultText === undefined && output.stopReason !== "aborted") {
            reject(new Error(`claude exited with code ${code}${stderrTail ? `: ${stderrTail}` : ""}`));
          } else {
            resolve();
          }
        });
      });

      const prompt = buildPrompt(context);
      child.stdin.write(
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "text", text: prompt }],
          },
        }) + "\n",
      );
      child.stdin.end();

      for await (const line of rl) {
        if (options?.signal?.aborted) throw new Error("Request was aborted");
        if (!line.trim()) continue;

        let event: Json;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }

        assertSafeInit(event);
        assertNoOverage(event);

        if (event.type === "system" && event.subtype === "init") {
          const actualModel = event.model;
          if (actualModel && output.model === "default") output.model = String(actualModel);
        }

        if (event.type === "stream_event") {
          const ev = event.event ?? {};
          if (ev.type === "content_block_start") {
            const block = ev.content_block ?? {};
            if (block.type === "text") {
              const piIndex = output.content.length;
              output.content.push({ type: "text", text: block.text ?? "" });
              textBlocks.set(ev.index, { claudeIndex: ev.index, piIndex });
              stream.push({ type: "text_start", contentIndex: piIndex, partial: output });
              if (block.text) stream.push({ type: "text_delta", contentIndex: piIndex, delta: block.text, partial: output });
            } else if (block.type === "tool_use") {
              // Claude Code executes its own tools internally. Surface a compact note as text
              // only if the model later emits no user-facing text.
            }
          } else if (ev.type === "content_block_delta") {
            const active = textBlocks.get(ev.index);
            const delta = ev.delta ?? {};
            if (active && delta.type === "text_delta" && typeof delta.text === "string") {
              const block = output.content[active.piIndex] as any;
              if (block?.type === "text") block.text += delta.text;
              stream.push({ type: "text_delta", contentIndex: active.piIndex, delta: delta.text, partial: output });
            }
          } else if (ev.type === "content_block_stop") {
            const active = textBlocks.get(ev.index);
            if (active) {
              const block = output.content[active.piIndex] as any;
              stream.push({ type: "text_end", contentIndex: active.piIndex, content: block?.text ?? "", partial: output });
              textBlocks.delete(ev.index);
            }
          } else if (ev.type === "message_delta") {
            output.stopReason = mapStopReason(ev.delta?.stop_reason);
            updateUsage(output, ev.usage);
          }
        } else if (event.type === "assistant" && output.content.length === 0) {
          // Fallback for cases where partial streaming is not emitted.
          const text = (event.message?.content ?? [])
            .filter((block: any) => block.type === "text")
            .map((block: any) => block.text)
            .join("\n");
          if (text) {
            output.content.push({ type: "text", text });
            stream.push({ type: "text_start", contentIndex: 0, partial: output });
            stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: output });
            stream.push({ type: "text_end", contentIndex: 0, content: text, partial: output });
          }
          updateUsage(output, event.message?.usage);
        } else if (event.type === "result") {
          finalResultText = event.result ?? "";
          output.stopReason = event.is_error ? "error" : mapStopReason(event.stop_reason);
          updateUsage(output, event.usage, event.total_cost_usd);
          if (event.is_error) {
            output.errorMessage = event.result || event.api_error_status || "Claude Code returned an error";
          }
          break;
        }
      }

      await done.catch((err) => {
        if (finalResultText === undefined) throw err;
      });

      if (output.content.length === 0 && finalResultText) {
        output.content.push({ type: "text", text: finalResultText });
        stream.push({ type: "text_start", contentIndex: 0, partial: output });
        stream.push({ type: "text_delta", contentIndex: 0, delta: finalResultText, partial: output });
        stream.push({ type: "text_end", contentIndex: 0, content: finalResultText, partial: output });
      }

      if (output.stopReason === "error") {
        stream.push({ type: "error", reason: "error", error: output });
      } else {
        stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
      }
      stream.end();
      options?.signal?.removeEventListener("abort", abort);
    } catch (error) {
      if (child) killProcess(child);
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("claude-code-status", {
    description: "Show Claude Code auth and provider safety status",
    handler: async (_args, ctx) => {
      const status = await runCommand("claude", ["auth", "status"]);
      if (status.code !== 0) {
        ctx.ui.notify(`Claude Code auth status failed: ${status.stderr || status.stdout}`, "error");
        return;
      }

      let parsed: any;
      try {
        parsed = JSON.parse(status.stdout);
      } catch {
        ctx.ui.notify(status.stdout.trim() || "Claude Code auth status returned no output", "info");
        return;
      }

      const lines = [
        `loggedIn: ${parsed.loggedIn}`,
        `authMethod: ${parsed.authMethod ?? "unknown"}`,
        `apiProvider: ${parsed.apiProvider ?? "unknown"}`,
        `subscriptionType: ${parsed.subscriptionType ?? "unknown"}`,
        `email: ${parsed.email ?? "unknown"}`,
        `permissionMode: ${process.env.PI_CLAUDE_CODE_PERMISSION_MODE || "bypassPermissions"}`,
        "safety: strips ANTHROPIC_* API env vars; rejects apiKeySource != none; rejects isUsingOverage=true",
      ];
      ctx.ui.notify(lines.join("\n"), parsed.loggedIn ? "info" : "error");
    },
  });

  pi.unregisterProvider?.(PROVIDER);
  pi.registerProvider(PROVIDER, {
    name: "Claude Code",
    baseUrl: "claude-code://stream-json",
    apiKey: "claude-code-subscription",
    api: "claude-code-stream-json",
    models: [
      {
        id: "default",
        name: "Claude Code Default",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 64000,
      },
      {
        id: "sonnet",
        name: "Claude Code Sonnet",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 64000,
      },
      {
        id: "opus",
        name: "Claude Code Opus",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 64000,
      },
    ],
    streamSimple: streamClaudeCode,
  });
}
