/**
 * What a permission or share link holds besides its columns: what was asked
 * and what its owner chose (`terms`, a JSON object in both backends). The
 * stores parse it once, as they read a row, so the rest of the code reads
 * typed fields instead of casting.
 *
 * Every row so far is version 1 and carries no version key; a later version
 * adds `v` and a schema of its own here, and `parsePermissionTerms` reads
 * both. Keys this version does not name are kept as they are, so a row
 * written by a later server, or one with keys no longer read, round-trips.
 */
import { z } from 'zod';

/** The owner's choices for a capability's options (`BindingOption`), by option name. */
export const bindingsSchema = z.record(z.string(), z.unknown());

/**
 * A scoped rule's scope: a time range (`window`, `event_window`; an open end
 * is null, and `titles` says whether titles are shown) or the recipients a
 * write may go to (`recipients`, `to` as a list).
 */
export const scopeSchema = z.looseObject({
  from: z.string().nullable().optional(),
  to: z
    .union([z.string(), z.array(z.string())])
    .nullable()
    .optional(),
  titles: z.boolean().optional(),
});

/** Version 1, as every row so far holds it. */
const fields = {
  /** An exact rule's inputs, in canonical form. */
  inputs: z.record(z.string(), z.unknown()).optional(),
  /** A scoped rule's scope. */
  scope: scopeSchema.optional(),
  /** The owner checks each result of a read before it is released. */
  before_release: z.boolean().optional(),
  /** The owner confirms each exact write before it runs. */
  before_mutation: z.boolean().optional(),
  /** The parts a read shares, by the client API's `returned_fields` names; every part when left out. */
  returned_fields: z.array(z.string()).optional(),
  /** The holder may download the records' attachments. */
  attachment_downloads: z.boolean().optional(),
  /** The owner's choices for every account. */
  bindings: bindingsSchema.optional(),
  /** The owner's choices for one account, by connection ID, over `bindings`. */
  account_bindings: z.record(z.string(), bindingsSchema).optional(),
  /** The digest of the first write the owner read when approving. */
  reviewed_digest: z.string().optional(),
  /** The permission a request for longer extends. */
  extends: z.string().optional(),
  /**
   * One own agent's read its person asked to approve first (Ask each time, or
   * Auto that asked): approved for that call alone, for a short while (D267).
   */
  each_time: z.boolean().optional(),
  /**
   * Why such a request asks (D267): the tool set to Ask each time or Auto, its
   * label, the account's label where the read touched one, and where Auto
   * asked, the server's reason (D264), as a held review says it.
   */
  asked_because: z
    .object({
      tool_id: z.string(),
      tool: z.string(),
      account: z.string().nullable(),
      note: z.string().optional(),
      /** The judge's scores where Auto asked it (D268). */
      scores: z
        .object({
          fits: z.number().nullable(),
          sensitive: z.number().nullable(),
          injected: z.number().nullable(),
          risk: z.object({ level: z.string(), confidence: z.number().nullable() }),
        })
        .optional(),
    })
    .optional(),
} as const;

export const permissionTermsV1 = z.looseObject(fields);

/** The terms of a permission or a share link, version 1. */
export type PermissionTerms = z.infer<typeof permissionTermsV1>;

/** A scoped rule's scope as the terms hold it. */
export type PermissionScope = z.infer<typeof scopeSchema>;

/** The version a row without `v` is. */
export const PERMISSION_TERMS_VERSION = 1;

/**
 * Terms as the stores read them from a row. A known key whose value has the
 * wrong shape is left out, as the readers before this schema treated one
 * (each checked its own key and ignored anything else); unknown keys stay.
 * Anything that is not a JSON object reads as no terms.
 */
export function parsePermissionTerms(value: unknown): PermissionTerms {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const version = raw.v ?? PERMISSION_TERMS_VERSION;
  if (version !== PERMISSION_TERMS_VERSION)
    throw new Error(
      `permission terms version ${JSON.stringify(version)} is newer than this server`,
    );
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(raw)) {
    const schema = (fields as Record<string, z.ZodType>)[key];
    if (!schema) {
      out[key] = item;
      continue;
    }
    const parsed = schema.safeParse(item);
    if (parsed.success && parsed.data !== undefined) out[key] = parsed.data;
  }
  return out as PermissionTerms;
}

/** Terms about to be written: checked against the schema, refused when a known key is malformed. */
export function checkPermissionTerms(value: PermissionTerms): PermissionTerms {
  return permissionTermsV1.parse(value);
}
