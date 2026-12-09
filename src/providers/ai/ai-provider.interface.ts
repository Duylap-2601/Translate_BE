export const AI_PROVIDER = Symbol('AI_PROVIDER');

export interface TranscribeOptions {
  audio: Buffer;
  filename: string;
  language?: string;
  model?: string;
}

export interface TranscriptionResult {
  text: string;
  durationMs?: number;
  segments: Array<{
    startMs: number;
    endMs: number;
    text: string;
  }>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface CompleteOptions {
  temperature?: number;
  maxTokens?: number;
  responseFormat?: 'json_object';
  reasoningEffort?: 'low' | 'medium' | 'high';
  /**
   * Marks a speculative live call (BR-012): it routes through the live-only
   * endpoint when one is configured, otherwise the text endpoint.
   */
  fast?: boolean;
}

export interface SpeechOptions {
  voice?: string;
  model?: string;
}

/**
 * Abstraction over any OpenAI-compatible AI backend (OpenAI, Groq, OpenRouter,
 * LocalAI, Ollama's OpenAI-compatible endpoint, LiteLLM proxy, ...).
 * Implement this interface to plug in a non-OpenAI-compatible provider.
 */
export interface AiProvider {
  transcribe(options: TranscribeOptions): Promise<TranscriptionResult>;
  complete(
    messages: ChatMessage[],
    model: string,
    options?: CompleteOptions,
  ): Promise<string>;
  completeStream?(
    messages: ChatMessage[],
    model: string,
    options: CompleteOptions,
    onDelta: (accumulatedText: string) => void,
  ): Promise<string>;
  synthesizeSpeech(text: string, options?: SpeechOptions): Promise<Buffer>;
}
