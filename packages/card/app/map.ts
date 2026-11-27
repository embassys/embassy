// A location result's map images: Apple Maps snapshot URLs the service signs
// and sends in the result's _meta, never to the model.

export const CARD_MAP = "ai.embassys/map";

export type MapImage = { light: string; dark?: string };

const SNAPSHOT = "https://snapshot.apple-mapkit.com/";

/** The map images, if the value holds Apple snapshot URLs and nothing else. */
export function mapImage(value: unknown): MapImage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const {light, dark} = value as Record<string, unknown>;
  const apple = (url: unknown): url is string => typeof url === "string" && url.startsWith(SNAPSHOT);
  return apple(light) ? {light, dark: apple(dark) ? dark : undefined} : undefined;
}
