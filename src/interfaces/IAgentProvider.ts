import type { ChatMessage, AgentEvents } from "../types";

/**
 * Abstraction over AI agent providers (Claude, Codex, etc.).
 * Allows ChatView and other consumers to work with any provider
 * without knowing the underlying SDK details.
 */
export interface IAgentProvider {
  /** Send a message and get the final response. Streams updates via event handlers. */
  sendMessage(content: string, maxRetries?: number): Promise<ChatMessage>;

  /** Set event handlers for streaming UI updates. */
  setEventHandlers(events: Partial<AgentEvents>): void;

  /** Cancel the current streaming request. */
  cancelStream(): void;

  /** Clear conversation history (starts a new session). */
  clearHistory(): void;

  /** Get the current session/thread ID. */
  getSessionId(): string | null;

  /** Resume a previous session/thread. */
  setSessionId(sessionId: string): void;

  /** Check if the provider is ready (has authentication configured). */
  isReady(): boolean;

  /** Get the provider name for display purposes. */
  getProviderName(): string;
}
