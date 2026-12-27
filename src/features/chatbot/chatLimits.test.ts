import { describe, it, expect } from 'vitest';
import { imageProblem, MAX_IMAGE_BYTES } from './chatLimits';

const dataUrl = (type: string, bytes: number) =>
  `data:${type};base64,${btoa('a'.repeat(bytes))}`;

describe('imageProblem', () => {
  it.each(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])('accepts %s', (type) => {
    expect(imageProblem(dataUrl(type, 10))).toBeNull();
  });

  it.each(['image/gif', 'image/heic', 'image/svg+xml', 'application/pdf', ''])('rejects "%s"', (type) => {
    expect(imageProblem(dataUrl(type, 10))).toContain('Only JPEG, PNG and WebP');
  });

  it('measures the decoded size exactly', () => {
    expect(imageProblem(dataUrl('image/png', MAX_IMAGE_BYTES))).toBeNull();
    expect(imageProblem(dataUrl('image/png', MAX_IMAGE_BYTES + 1))).toContain('5 MB');
    expect(imageProblem(dataUrl('image/png', MAX_IMAGE_BYTES + 2))).toContain('5 MB');
  });
});
