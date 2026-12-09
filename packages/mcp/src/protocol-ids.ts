/**
 * Identifiers the MCP server puts on the wire. They are compatibility
 * identifiers: the card, hosts that cached a result and assistants that learned
 * them read these exact strings, so a value changes only together with them
 * (see docs/compatibility.md). Names in code may change; values may not.
 */
import { CARD_URI, VERSION_URI } from '@embassys/card';

/** The server's name in `initialize`. */
export const SERVER_NAME = 'embassy';

/** The `_meta` key a write's result carries its records under for the card, unflattened. */
export const RECORDS_META = 'ai.embassys/records';

/**
 * The `_meta` key a result carries its presentation under: the catalog's
 * capability, kind and services, which the card's sandbox cannot fetch.
 */
export const PRESENTATION_META = 'ai.embassys/presentation';

/** The MCP events extension (`events/subscribe`), as `capabilities.extensions` names it. */
export const EVENTS_EXTENSION = 'ai.embassys/events';

/**
 * The MCP Events extension as the specification names it (SEP-3415), advertised
 * beside `EVENTS_EXTENSION`; a client that declares it gets its error codes (D266).
 */
export const STANDARD_EVENTS_EXTENSION = 'io.modelcontextprotocol/events';

/** The MCP skills extension, as `capabilities.extensions` names it. */
export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';

/** The MCP out-of-band file transfer extension (`capabilities.extensions` and `_meta`, D282). */
export const FILES_EXTENSION = 'io.modelcontextprotocol/files';

/** The elicitation that asks which account a write acts from (a one-choice form). */
export const ACCOUNT_QUESTION = 'embassys.account';

/** The elicitation that offers the page to approve or confirm (URL mode). */
export const OPEN_QUESTION = 'embassys.open';

/** The skill: its name and the URI its text is read at. */
export const SKILL_NAME = 'embassys-access';
export const SKILL_URI = `skill://embassys/${SKILL_NAME}/SKILL.md`;

/**
 * The card's resource (`ui://embassys/request-<hash>.html`, the hash of its
 * HTML) and the resource that names the current card (`embassys://app/version`),
 * both defined by `@embassys/card`.
 */
export { CARD_URI, VERSION_URI };

/**
 * Every card address a server has advertised, this one's and earlier builds':
 * a host that cached an older tool list asks for one of these.
 */
export const CARD_URI_TEMPLATE = 'ui://embassys/request-{hash}.html';
export const CARD_HASH = /^[0-9a-f]{16}$/;
