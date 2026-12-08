import { describe, expect, it } from 'vitest';
import { deriveProcessingStage, sanitizeErrorMessage } from './processing-stage.js';

describe('deriveProcessingStage', () => {
  it('maps non-PROCESSING statuses regardless of progress (BR-003)', () => {
    expect(deriveProcessingStage('QUEUED', 0)).toBe('queued');
    expect(deriveProcessingStage('QUEUED', 100)).toBe('queued');
    expect(deriveProcessingStage('COMPLETED', 100)).toBe('completed');
    expect(deriveProcessingStage('COMPLETED', 0)).toBe('completed');
    expect(deriveProcessingStage('FAILED', 0)).toBe('failed');
    expect(deriveProcessingStage('FAILED', 85)).toBe('failed');
  });

  it('maps PROCESSING progress onto the milestone matrix (BR-003)', () => {
    const cases: Array<[number, string]> = [
      [0, 'extracting_audio'],
      [10, 'extracting_audio'],
      [29, 'extracting_audio'],
      [30, 'transcribing'],
      [45, 'transcribing'],
      [59, 'transcribing'],
      [60, 'translating'],
      [70, 'translating'],
      [84, 'translating'],
      [85, 'persisting'],
      [99, 'persisting'],
      [100, 'persisting'],
    ];

    for (const [progress, stage] of cases) {
      expect(deriveProcessingStage('PROCESSING', progress)).toBe(stage);
    }
  });

  it('floors and clamps out-of-range progress defensively', () => {
    expect(deriveProcessingStage('PROCESSING', 29.9)).toBe('extracting_audio');
    expect(deriveProcessingStage('PROCESSING', 30.0)).toBe('transcribing');
    expect(deriveProcessingStage('PROCESSING', -5)).toBe('extracting_audio');
    expect(deriveProcessingStage('PROCESSING', 150)).toBe('persisting');
    expect(deriveProcessingStage('PROCESSING', Number.NaN)).toBe('extracting_audio');
  });
});

describe('sanitizeErrorMessage (F1)', () => {
  it.each([
    ['gsk_1234567890abcdef', 'gsk_'],
    ['sk-secret123', 'sk-'],
    ['AIzaSyA1b2C3d4E5f6', 'AIza'],
  ])('redacts a %s credential', (token) => {
    expect(sanitizeErrorMessage(`provider error: ${token} rejected`)).toBe(
      'provider error: [redacted] rejected',
    );
  });

  it('leaves a message without a credential unchanged', () => {
    expect(sanitizeErrorMessage('stt down')).toBe('stt down');
  });
});
