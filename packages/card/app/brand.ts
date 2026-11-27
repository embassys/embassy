// The name the card shows (D89): the server's brand, which it writes into the
// card's page as it serves it (`cardHtml` in src/index.ts), else Embassys.
import { DEFAULT_BRAND } from "./default-brand.ts";

export { DEFAULT_BRAND };

export function brandName(): string {
  return document.querySelector<HTMLMetaElement>('meta[name="embassys-brand"]')?.content || DEFAULT_BRAND;
}

/** Whether the server named a brand without Embassys' wordmark, drawn as its name (D113). */
export function textWordmark(): boolean {
  return document.querySelector<HTMLMetaElement>('meta[name="embassys-wordmark"]')?.content === "text";
}
