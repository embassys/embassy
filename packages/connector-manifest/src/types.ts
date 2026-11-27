/**
 * A connector file, format 1, as `connectorSchema` takes it (`schema.ts`).
 * The schema is what checks a file; these types are what the compiler reads
 * once it has passed.
 */
import type { FIELD_FORMATS, LIMIT_TYPES } from './schema.ts';

/** A CEL expression, as written in the file. */
export type Expr = string;

export type LimitType = (typeof LIMIT_TYPES)[number];
export type FieldFormat = (typeof FIELD_FORMATS)[number];

export interface ApiSpec {
  /** The OpenAPI 3 document's https URL, or a path in the upload. */
  openapi: string;
  /** Its SHA-256, in lowercase hex, pinned at publish. */
  sha256: string;
  /** The operationIds kept. */
  operations: string[];
  /** Headers every call to it sends, such as `Notion-Version`. */
  headers?: Record<string, string>;
  /** Kept operations that change nothing though they are no GET, such as a search sent as a POST. */
  readOnly?: string[];
}

export interface Identify {
  call: string;
  with?: WithValues;
  subject: Expr;
  label: Expr;
}

export interface OAuth2Spec {
  type: 'oauth2';
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl?: string;
  pkce?: 'S256' | 'none';
  clientAuth?: 'basic' | 'body';
  scopes: string[];
  scopeSeparator?: ' ' | ',';
  extraParams?: Record<string, string>;
  tokenResponse?: { accessToken?: Expr; refreshToken?: Expr; expiresIn?: Expr; scopes?: Expr };
  identify: Identify;
}

export interface ApiKeySpec {
  type: 'api_key';
  label: string;
  help?: string;
  send: { in: 'header' | 'query'; name: string; value: Expr };
  identify: Identify;
}

export interface Picker {
  call: string;
  with?: WithValues;
  items: Expr;
  value: Expr;
  label: Expr;
}

/** A call's parameters and body: CEL expressions, numbers, booleans, or objects of them. */
export type WithValue = Expr | number | boolean | { [key: string]: WithValue };
export type WithValues = Record<string, WithValue>;

export interface Field {
  type?: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';
  format?: FieldFormat;
  description?: string;
  enum?: (string | number)[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
  items?: Field;
  properties?: Record<string, Field>;
  default?: unknown;
  optional?: boolean;
  untrusted?: boolean;
  from?: string;
}

export interface Limit {
  type: LimitType;
  label: string;
  options?: string;
  of?: string[];
}

export interface Output {
  /** A shared kind (`embassy:task@1`) or the record's fields. */
  record: string | Record<string, Field>;
  map: Record<string, Expr>;
  id?: string;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  effect: 'read' | 'write';
  call: string;
  input: Record<string, Field>;
  with: WithValues;
  items?: Expr;
  page?: { input: string; next: Expr };
  limits?: Record<string, Limit>;
  guard?: Expr[];
  output: Output;
  release?: Expr[];
  redact?: { drop_unless_in: Expr };
  preview?: { label: string; value: Expr }[];
}

export interface ConnectorFile {
  manifest: 'embassy.connector/1';
  name: string;
  version: string;
  title: string;
  description?: string;
  icon?: string;
  links?: { privacy?: string; terms?: string; docs?: string; support?: string };
  apis: Record<string, ApiSpec>;
  auth: OAuth2Spec | ApiKeySpec;
  options?: Record<string, Picker>;
  tools: Tool[];
}

/** Why a file or a document is refused: where, and what is wrong there. */
export interface Problem {
  /** A JSON Pointer into the file, such as `/tools/0/call`; empty for the whole file. */
  path: string;
  /** The line in the file it is on, from 1, when the file was text. */
  line?: number;
  message: string;
}
