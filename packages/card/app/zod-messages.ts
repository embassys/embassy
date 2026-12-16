/**
 * zod's messages in the card: one plain one. The card checks only what its
 * host sends and never shows zod's words to anyone, so zod's English
 * messages, with their long list of format names, are left out
 * (`scripts/render.ts`).
 */
export default function messages() {
  return { localeError: () => 'Invalid input' };
}
