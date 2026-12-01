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
  responseFormat?: 'json_object';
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
  synthesizeSpeech(text: string, options?: SpeechOptions): Promise<Buffer>;
}
