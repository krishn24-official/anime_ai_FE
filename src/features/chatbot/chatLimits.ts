/** Limits the backend enforces on /agent and /chat (app/api/chat_input.py). */
export const MAX_MESSAGE_CHARS = 1000;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/** Why a picture (as a data URL) can't be sent, or null if it can. */
export const imageProblem = (dataUrl: string): string | null => {
  const match = dataUrl.match(/^data:([^;,]*);base64,/);
  if (!match || !IMAGE_TYPES.includes(match[1].replace('image/jpg', 'image/jpeg'))) {
    return 'Only JPEG, PNG and WebP images are supported.';
  }
  const base64Length = dataUrl.length - match[0].length;
  const padding = dataUrl.endsWith('==') ? 2 : dataUrl.endsWith('=') ? 1 : 0;
  if ((base64Length / 4) * 3 - padding > MAX_IMAGE_BYTES) {
    return 'This image is larger than 5 MB. Please choose a smaller one.';
  }
  return null;
};
