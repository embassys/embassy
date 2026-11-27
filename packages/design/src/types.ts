/** A file the server serves under /assets. */
export interface Asset {
  type: string;
  /** Whether `body` is base64 (fonts) or text (stylesheets and SVG). */
  base64: boolean;
  body: string;
}
