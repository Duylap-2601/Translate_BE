export type AiProviderName =
  | 'openai'
  | 'groq'
  | 'openrouter'
  | 'ollama'
  | 'localai'
  | 'custom';

export interface ProviderDefaults {
  baseUrl?: string;
  transcriptionModel: string;
  translationModel: string;
  ttsModel: string;
  ttsVoice: string;
}

/**
 * Sensible defaults per provider. All of these speak the OpenAI-compatible API,
 * so one provider implementation covers them. Empty model strings mean the
 * provider does not support that capability (set the matching AI_*_MODEL to a
 * compatible endpoint/model to enable it).
 */
export const AI_PROVIDER_DEFAULTS: Record<AiProviderName, ProviderDefaults> = {
  openai: {
    transcriptionModel: 'whisper-1',
    translationModel: 'gpt-4o-mini',
    ttsModel: 'tts-1',
    ttsVoice: 'alloy',
  },
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    transcriptionModel: 'whisper-large-v3-turbo',
    translationModel: 'openai/gpt-oss-20b',
    ttsModel: 'canopylabs/orpheus-v1-english',
    ttsVoice: 'troy',
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    transcriptionModel: '',
    translationModel: 'openai/gpt-4o-mini',
    ttsModel: '',
    ttsVoice: 'alloy',
  },
  ollama: {
    baseUrl: 'http://localhost:11434/v1',
    transcriptionModel: '',
    translationModel: 'llama3.2',
    ttsModel: '',
    ttsVoice: 'alloy',
  },
  localai: {
    baseUrl: 'http://localhost:8080/v1',
    transcriptionModel: 'whisper-1',
    translationModel: 'gpt-4o-mini',
    ttsModel: 'tts-1',
    ttsVoice: 'alloy',
  },
  custom: {
    transcriptionModel: '',
    translationModel: '',
    ttsModel: '',
    ttsVoice: 'alloy',
  },
};
