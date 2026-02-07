import { App } from "obsidian";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { Codex, type ThreadEvent, type ThreadItem } from "@openai/codex-sdk";
import type ClaudeCodePlugin from "../main";
import { ChatMessage, ToolCall, AgentEvents } from "../types";
import { logger } from "../utils/Logger";
import { classifyError } from "../utils/errors";
import type { IAgentProvider } from "../interfaces/IAgentProvider";

export class CodexAgentProvider implements IAgentProvider {
  private plugin: ClaudeCodePlugin;
  private app: App;
  private vaultPath: string;
  private events: Partial<AgentEvents> = {};
  private sessionId: string | null = null;
  private cancelled = false;
  private isStreaming = false;

  // Permission memory for "remember this session".
  private approvedTools: Set<string> = new Set();

  // Track current tool calls for status updates.
  private currentToolCalls: ToolCall[] = [];

  constructor(plugin: ClaudeCodePlugin) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.vaultPath = this.getVaultPath();
  }

  // Get the provider name for display purposes.
  getProviderName(): string {
    return "Codex";
  }

  private getVaultPath(): string {
    const adapter = this.plugin.app.vault.adapter as any;
    return adapter.basePath || "";
  }

  // Set event handlers for UI updates.
  setEventHandlers(events: Partial<AgentEvents>): void {
    this.events = events;
  }

  // Send a message with automatic retry for transient errors.
  async sendMessage(content: string, maxRetries = 2): Promise<ChatMessage> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await this.sendMessageInternal(content);
      } catch (error) {
        lastError = error as Error;
        const errorType = classifyError(lastError);

        logger.warn("CodexAgentProvider", `Attempt ${attempt + 1} failed`, {
          errorType,
          message: lastError.message,
          willRetry: errorType === "transient" && attempt < maxRetries,
        });

        // Only retry transient errors.
        if (errorType !== "transient" || attempt >= maxRetries) {
          // Attach error type to the error for UI handling.
          (lastError as any).errorType = errorType;
          throw lastError;
        }

        // Wait before retry with exponential backoff (1s, 2s, 4s...).
        await this.sleep(1000 * Math.pow(2, attempt));
      }
    }

    throw lastError;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Find the Codex CLI executable path.
  private findCodexExecutable(): string | undefined {
    const homeDir = os.homedir();

    // Common locations to check.
    const possiblePaths: string[] = [
      // User's npm global bin from NVM_BIN env var.
      process.env.NVM_BIN ? `${process.env.NVM_BIN}/codex` : null,

      // Common nvm paths - check multiple node versions dynamically.
      // Will be populated below from the nvm directory scan.

      // User local bin.
      `${homeDir}/.local/bin/codex`,

      // npm global without nvm.
      `${homeDir}/.npm-global/bin/codex`,
      `${homeDir}/npm/bin/codex`,

      // Standard npm global.
      "/usr/local/bin/codex",

      // Homebrew on macOS.
      "/opt/homebrew/bin/codex",

      // Linux global.
      "/usr/bin/codex",
    ].filter((p): p is string => p !== null);

    // Also check all nvm versions dynamically.
    const nvmDir = `${homeDir}/.nvm/versions/node`;
    try {
      if (fs.existsSync(nvmDir)) {
        const versions = fs.readdirSync(nvmDir);
        for (const ver of versions) {
          const codexPath = path.join(nvmDir, ver, "bin", "codex");
          if (!possiblePaths.includes(codexPath)) {
            possiblePaths.push(codexPath);
          }
        }
      }
    } catch {
      // Ignore errors reading nvm directory.
    }

    // Check if any exist.
    for (const p of possiblePaths) {
      try {
        if (fs.existsSync(p)) {
          logger.info("CodexAgentProvider", "Found Codex executable", { path: p });
          return p;
        }
      } catch {
        // Ignore individual path check errors.
      }
    }

    logger.warn("CodexAgentProvider", "Could not find Codex executable", { checkedPaths: possiblePaths });
    return undefined;
  }

  // Internal send implementation - handles actual Codex SDK interaction.
  private async sendMessageInternal(content: string): Promise<ChatMessage> {
    logger.info("CodexAgentProvider", "sendMessageInternal called", {
      contentLength: content.length,
      preview: content.slice(0, 50),
    });

    this.cancelled = false;
    this.isStreaming = true;
    this.events.onStreamingStart?.();

    const toolCalls: ToolCall[] = [];
    this.currentToolCalls = toolCalls;
    let finalContent = "";
    const messageId = this.generateId();

    try {
      // Build environment with OpenAI API key if provided.
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      if (this.plugin.settings.openaiApiKey) {
        env.OPENAI_API_KEY = this.plugin.settings.openaiApiKey;
        logger.debug("CodexAgentProvider", "Using OpenAI API key from settings");
      }

      const hasApiKey = !!(env.OPENAI_API_KEY);
      const hasCliAuth = this.hasCodexCliAuth();
      logger.info("CodexAgentProvider", "Auth status", {
        hasApiKey,
        hasCliAuth,
        model: this.plugin.settings.codexModel,
        cwd: this.vaultPath,
      });

      if (!hasApiKey && !hasCliAuth) {
        throw new Error(
          "OpenAI authentication is not configured. Either run 'codex auth' in your terminal, set an API key in plugin settings, or set the OPENAI_API_KEY environment variable."
        );
      }

      // Ensure Codex executable's directory is in PATH if found.
      const codexExecutable = this.findCodexExecutable();
      if (codexExecutable) {
        const codexDir = path.dirname(codexExecutable);
        if (env.PATH && !env.PATH.includes(codexDir)) {
          env.PATH = `${codexDir}:${env.PATH}`;
        } else if (!env.PATH) {
          env.PATH = codexDir;
        }
        logger.info("CodexAgentProvider", "Found Codex CLI", { codexExecutable, pathAddition: codexDir });
      }

      // Create the Codex client instance.
      const codexOptions: Record<string, unknown> = { env };
      if (codexExecutable) {
        codexOptions.codexPathOverride = codexExecutable;
      }
      if (this.plugin.settings.openaiApiKey) {
        codexOptions.apiKey = this.plugin.settings.openaiApiKey;
      }
      const codex = new Codex(codexOptions);

      // Thread options shared between start and resume.
      const threadOptions = {
        model: this.plugin.settings.codexModel || undefined,
        workingDirectory: this.vaultPath,
        skipGitRepoCheck: true,
      };

      // Start or resume a thread.
      let thread;
      if (this.sessionId) {
        try {
          thread = codex.resumeThread(this.sessionId, threadOptions);
          logger.info("CodexAgentProvider", "Resumed existing thread", { threadId: this.sessionId });
        } catch (resumeError) {
          logger.warn("CodexAgentProvider", "Failed to resume thread, starting new one", {
            threadId: this.sessionId,
            error: String(resumeError),
          });
          thread = codex.startThread(threadOptions);
          this.sessionId = thread.id;
        }
      } else {
        thread = codex.startThread(threadOptions);
        this.sessionId = thread.id;
        logger.info("CodexAgentProvider", "Started new thread", { threadId: this.sessionId });
      }

      // Run the prompt and stream events.
      const { events } = await thread.runStreamed(content);

      for await (const event of events) {
        // Check for cancellation.
        if (this.cancelled) {
          logger.info("CodexAgentProvider", "Stream cancelled by user");
          break;
        }

        const itemType = "item" in event ? (event.item as ThreadItem)?.type : undefined;
        const itemId = "item" in event ? (event.item as ThreadItem)?.id : undefined;
        logger.debug("CodexAgentProvider", "Received Codex event", {
          type: event.type,
          itemType,
          itemId,
        });

        switch (event.type) {
          case "thread.started":
            logger.info("CodexAgentProvider", "Thread started");
            break;

          case "turn.started":
            logger.info("CodexAgentProvider", "Turn started");
            break;

          case "item.started":
            this.handleItemStarted(event.item, toolCalls, messageId);
            break;

          case "item.updated":
            this.handleItemUpdated(event.item, toolCalls, messageId);
            // Update finalContent if this is an agent_message with text.
            if (event.item.type === "agent_message") {
              if (event.item.text) {
                finalContent = event.item.text;
              }
            }
            break;

          case "item.completed":
            this.handleItemCompleted(event.item, toolCalls, messageId);
            // Capture final text from completed agent_message items.
            if (event.item.type === "agent_message") {
              if (event.item.text) {
                finalContent = event.item.text;
              }
            }
            break;

          case "turn.completed":
            logger.info("CodexAgentProvider", "Turn completed");
            // Mark any remaining running tools as success.
            for (const tc of toolCalls) {
              if (tc.status === "running") {
                tc.status = "success";
                tc.endTime = Date.now();
                this.events.onToolResult?.(tc.id, "", false);
              }
            }
            // Emit final non-streaming message.
            this.events.onMessage?.({
              id: messageId,
              role: "assistant",
              content: finalContent,
              timestamp: Date.now(),
              toolCalls: toolCalls.length > 0 ? [...toolCalls] : undefined,
              isStreaming: false,
            });
            break;

          case "turn.failed":
            logger.error("CodexAgentProvider", "Turn failed", {
              error: event.error.message,
            });
            // Mark running tools as error.
            for (const tc of toolCalls) {
              if (tc.status === "running") {
                tc.status = "error";
                tc.error = event.error.message || "Turn failed";
                tc.endTime = Date.now();
              }
            }
            throw new Error(event.error.message || "Codex turn failed");

          case "error":
            logger.error("CodexAgentProvider", "Stream error", {
              error: event.message,
            });
            throw new Error(event.message || "Codex stream error");
        }
      }

      logger.info("CodexAgentProvider", "sendMessage returning response", {
        contentLength: finalContent.length,
        toolCallCount: toolCalls.length,
      });

      return {
        id: messageId,
        role: "assistant",
        content: finalContent,
        timestamp: Date.now(),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        isStreaming: false,
      };
    } catch (error) {
      logger.error("CodexAgentProvider", "sendMessage error", {
        error: String(error),
        name: (error as Error).name,
        stack: (error as Error).stack,
      });
      if ((error as Error).name !== "AbortError") {
        this.events.onError?.(
          error instanceof Error ? error : new Error(String(error))
        );
      }
      throw error;
    } finally {
      this.isStreaming = false;
      this.events.onStreamingEnd?.();
    }
  }

  // Handle item.started events by creating tool call entries.
  private handleItemStarted(item: ThreadItem, toolCalls: ToolCall[], _messageId: string): void {
    switch (item.type) {
      case "command_execution": {
        const toolCall: ToolCall = {
          id: item.id || this.generateId(),
          name: "Bash",
          input: { command: item.command || "" },
          status: "running",
          startTime: Date.now(),
        };
        toolCalls.push(toolCall);
        this.events.onToolCall?.(toolCall);
        logger.debug("CodexAgentProvider", "Command execution started", {
          toolCallId: toolCall.id,
          command: item.command,
        });
        break;
      }

      case "file_change": {
        const filePaths = item.changes?.map((c) => c.path).join(", ") || "";
        const toolCall: ToolCall = {
          id: item.id || this.generateId(),
          name: "Edit",
          input: {
            files: filePaths,
            changes: item.changes || [],
          },
          status: "running",
          startTime: Date.now(),
        };
        toolCalls.push(toolCall);
        this.events.onToolCall?.(toolCall);
        logger.debug("CodexAgentProvider", "File change started", {
          toolCallId: toolCall.id,
          files: filePaths,
        });
        break;
      }

      case "mcp_tool_call": {
        const toolCall: ToolCall = {
          id: item.id || this.generateId(),
          name: item.tool || "unknown_tool",
          input: (item.arguments as Record<string, unknown>) || {},
          status: "running",
          startTime: Date.now(),
        };
        toolCalls.push(toolCall);
        this.events.onToolCall?.(toolCall);
        logger.debug("CodexAgentProvider", "MCP tool call started", {
          toolCallId: toolCall.id,
          tool: item.tool,
        });
        break;
      }

      case "web_search": {
        const toolCall: ToolCall = {
          id: item.id || this.generateId(),
          name: "WebSearch",
          input: { query: item.query || "" },
          status: "running",
          startTime: Date.now(),
        };
        toolCalls.push(toolCall);
        this.events.onToolCall?.(toolCall);
        logger.debug("CodexAgentProvider", "Web search started", {
          toolCallId: toolCall.id,
          query: item.query,
        });
        break;
      }

      case "reasoning": {
        // Reasoning items are internal thought - no tool call needed.
        logger.debug("CodexAgentProvider", "Reasoning item started", { itemId: item.id });
        break;
      }

      case "agent_message": {
        // Agent message will be handled in item.updated for streaming.
        logger.debug("CodexAgentProvider", "Agent message started", { itemId: item.id });
        break;
      }
    }
  }

  // Handle item.updated events by emitting streaming message updates.
  private handleItemUpdated(
    item: ThreadItem,
    toolCalls: ToolCall[],
    messageId: string,
  ): void {
    if (item.type === "agent_message") {
      // Streaming text update.
      const text = item.text || "";
      if (text) {
        this.events.onMessage?.({
          id: messageId,
          role: "assistant",
          content: text,
          timestamp: Date.now(),
          toolCalls: toolCalls.length > 0 ? [...toolCalls] : undefined,
          isStreaming: true,
        });
      }
    }
  }

  // Handle item.completed events by resolving tool calls.
  private handleItemCompleted(
    item: ThreadItem,
    toolCalls: ToolCall[],
    messageId: string,
  ): void {
    // Find the matching tool call and mark it as complete.
    const toolCall = toolCalls.find((tc) => tc.id === item.id);

    switch (item.type) {
      case "command_execution": {
        if (toolCall) {
          const isError = item.exit_code !== undefined && item.exit_code !== 0;
          toolCall.status = isError ? "error" : "success";
          toolCall.output = item.aggregated_output || "";
          toolCall.endTime = Date.now();
          if (isError) {
            toolCall.error = `Command exited with code ${item.exit_code}`;
          }
          this.events.onToolResult?.(toolCall.id, toolCall.output || "", isError);
        }
        break;
      }

      case "file_change": {
        if (toolCall) {
          const isError = item.status === "failed";
          const filePaths = item.changes?.map((c) => c.path).join(", ") || "unknown";
          toolCall.status = isError ? "error" : "success";
          toolCall.output = `File changed: ${filePaths}`;
          toolCall.endTime = Date.now();
          this.events.onToolResult?.(toolCall.id, toolCall.output, isError);
        }
        break;
      }

      case "mcp_tool_call": {
        if (toolCall) {
          const isError = item.status === "failed";
          toolCall.status = isError ? "error" : "success";
          toolCall.output = item.result ? JSON.stringify(item.result.content) : "";
          toolCall.endTime = Date.now();
          if (isError) {
            toolCall.error = item.error?.message || "MCP tool call failed";
          }
          this.events.onToolResult?.(toolCall.id, toolCall.output || "", isError);
        }
        break;
      }

      case "web_search": {
        if (toolCall) {
          toolCall.status = "success";
          toolCall.output = `Search completed: ${item.query}`;
          toolCall.endTime = Date.now();
          this.events.onToolResult?.(toolCall.id, toolCall.output, false);
        }
        break;
      }

      case "agent_message": {
        // Final message text is captured in the main loop.
        const text = item.text || "";
        if (text) {
          this.events.onMessage?.({
            id: messageId,
            role: "assistant",
            content: text,
            timestamp: Date.now(),
            toolCalls: toolCalls.length > 0 ? [...toolCalls] : undefined,
            isStreaming: true,
          });
        }
        break;
      }

      case "reasoning": {
        // Reasoning completed - no action needed.
        logger.debug("CodexAgentProvider", "Reasoning item completed", { itemId: item.id });
        break;
      }
    }
  }

  // Cancel the current streaming request.
  cancelStream(): void {
    if (this.isStreaming) {
      logger.info("CodexAgentProvider", "Cancelling stream");
      this.cancelled = true;

      // Mark any running tools as error due to cancellation.
      for (const tc of this.currentToolCalls) {
        if (tc.status === "running") {
          tc.status = "error";
          tc.error = "Cancelled by user";
          tc.endTime = Date.now();
        }
      }
    }
  }

  // Clear conversation history (starts a new session).
  clearHistory(): void {
    this.sessionId = null;
    this.approvedTools.clear();
  }

  // Get the current session/thread ID.
  getSessionId(): string | null {
    return this.sessionId;
  }

  // Resume a previous session/thread.
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  // Check if the client is ready (has API key or CLI auth configured).
  isReady(): boolean {
    return !!(
      this.plugin.settings.openaiApiKey ||
      process.env.OPENAI_API_KEY ||
      this.hasCodexCliAuth()
    );
  }

  // Check if the Codex CLI has stored auth credentials (e.g. from 'codex auth').
  private hasCodexCliAuth(): boolean {
    try {
      const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
      const authPath = path.join(codexHome, "auth.json");
      return fs.existsSync(authPath);
    } catch {
      return false;
    }
  }

  // Generate a unique message/tool call ID.
  private generateId(): string {
    return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  }
}
