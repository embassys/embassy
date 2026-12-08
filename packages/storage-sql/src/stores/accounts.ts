import { type AccountRecord, type AccountStore, type Consent, type Id } from '@embassys/storage';
import {
  and,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  like,
  lt,
  not,
  or,
  type SQL,
} from 'drizzle-orm';
import { uuidv7 } from '../ids.ts';
import { livePermission, type StoreContext } from './context.ts';

export function createAccountStore({ db, schema, now }: StoreContext): AccountStore {
  const {
    user: people,
    account: signIns,
    oauthConsent: consents,
    oauthClient: clients,
    permissions: grants,
    personBlocks: personBlockRows,
  } = schema;
  const live = (at: Date) => livePermission(grants, at);
  const accountOf = (
    row: Pick<typeof people.$inferSelect, keyof typeof personColumns>,
  ): AccountRecord => ({
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role === 'admin' ? 'admin' : 'member',
    username: row.username ?? null,
    usernameConfirmed: row.usernameConfirmed ?? false,
    image: row.image ?? null,
    emailVerified: row.emailVerified ?? false,
    publicProfile: row.publicProfile ?? false,
    requireOwnAgentApproval: row.requireOwnAgentApproval ?? false,
    locale: row.locale ?? 'en-GB',
    timezone: row.timezone ?? 'Europe/London',
    guest: row.guest ?? false,
    approval: row.approval ?? null,
    twoStep: row.twoFactorEnabled ?? false,
    createdAt: row.createdAt,
  });
  const personColumns = {
    id: people.id,
    email: people.email,
    name: people.name,
    role: people.role,
    username: people.username,
    usernameConfirmed: people.usernameConfirmed,
    image: people.image,
    emailVerified: people.emailVerified,
    publicProfile: people.publicProfile,
    requireOwnAgentApproval: people.requireOwnAgentApproval,
    locale: people.locale,
    timezone: people.timezone,
    guest: people.guest,
    approval: people.approval,
    twoFactorEnabled: people.twoFactorEnabled,
    createdAt: people.createdAt,
  };
  const consentColumns = {
    id: consents.id,
    userId: consents.userId,
    clientId: consents.clientId,
    createdAt: consents.createdAt,
  };
  /** A consent found by its person: Better Auth's `user_id` may be null, but not on these. */
  const consentOf = (
    row: Omit<Consent, 'userId'> & { userId: Id<'user'> | null },
    userId: Id<'user'>,
  ): Consent => ({ ...row, userId });
  const onePerson = async (where: SQL) => {
    const [row] = await db.select(personColumns).from(people).where(where);
    return row ? accountOf(row) : null;
  };
  const accounts: AccountStore = {
    find: (id) => onePerson(eq(people.id, id)),
    byEmail: (email) => onePerson(eq(people.email, email.trim().toLowerCase())),
    byUsername: (username) => onePerson(eq(people.username, username)),
    async list() {
      const rows = await db.select(personColumns).from(people).orderBy(people.createdAt, people.id);
      return rows.map(accountOf);
    },
    async countAdmins() {
      const [row] = await db.select({ n: count() }).from(people).where(eq(people.role, 'admin'));
      return Number(row?.n ?? 0);
    },
    async setRole(id, role) {
      const rows = await db
        .update(people)
        .set({ role, updatedAt: now() })
        .where(eq(people.id, id))
        .returning({ id: people.id });
      return rows.length > 0;
    },
    async setApproval(id, approval) {
      const rows = await db
        .update(people)
        .set({ approval, updatedAt: now() })
        .where(eq(people.id, id))
        .returning({ id: people.id });
      return rows.length > 0;
    },
    async delete(id) {
      const rows = await db.delete(people).where(eq(people.id, id)).returning({ id: people.id });
      return rows.length > 0;
    },
    async unconfirmed(before, limit) {
      const rows = await db
        .select({ id: people.id })
        .from(people)
        .where(and(eq(people.emailVerified, false), lt(people.createdAt, before)))
        .orderBy(people.createdAt, people.id)
        .limit(limit);
      return rows.map((row) => row.id);
    },
    async staleGuests(before, limit) {
      const { connections: owned, passkey: passkeys } = schema;
      const rows = await db
        .select({ id: people.id })
        .from(people)
        .where(
          and(
            eq(people.guest, true),
            lt(people.createdAt, before),
            // A sign-in of their own makes them someone who uses the server.
            not(
              exists(
                db.select({ id: signIns.id }).from(signIns).where(eq(signIns.userId, people.id)),
              ),
            ),
            not(
              exists(
                db.select({ id: passkeys.id }).from(passkeys).where(eq(passkeys.userId, people.id)),
              ),
            ),
            not(
              exists(db.select({ id: owned.id }).from(owned).where(eq(owned.ownerId, people.id))),
            ),
            // A permission they gave or hold that still runs, or a request
            // still open at `before`: one ends at the first of its answer, its
            // withdrawal and its lapse.
            not(
              exists(
                db
                  .select({ id: grants.id })
                  .from(grants)
                  .where(
                    or(
                      and(
                        or(eq(grants.ownerId, people.id), eq(grants.holderId, people.id)),
                        live(before),
                      ),
                      and(
                        eq(grants.ownerId, people.id),
                        gte(grants.requestExpiresAt, before),
                        or(isNull(grants.decidedAt), gte(grants.decidedAt, before)),
                        or(isNull(grants.endedAt), gte(grants.endedAt, before)),
                      ),
                    ),
                  ),
              ),
            ),
          ),
        )
        .orderBy(people.createdAt, people.id)
        .limit(limit);
      return rows.map((row) => row.id);
    },
    async idleStandIns(domain, before, limit) {
      const rows = await db
        .select({ id: people.id })
        .from(people)
        .where(
          and(
            like(people.email, `%@${domain}`),
            lt(people.createdAt, before),
            not(
              exists(
                db
                  .select({ id: grants.id })
                  .from(grants)
                  .where(or(eq(grants.ownerId, people.id), eq(grants.holderId, people.id))),
              ),
            ),
            // Someone blocked them: kept, so the block holds when they ask again (D144).
            not(
              exists(
                db
                  .select({ id: personBlockRows.blockedId })
                  .from(personBlockRows)
                  .where(eq(personBlockRows.blockedId, people.id)),
              ),
            ),
          ),
        )
        .orderBy(people.createdAt, people.id)
        .limit(limit);
      return rows.map((row) => row.id);
    },
    async signedInBy(providerId, accountId) {
      const [row] = await db
        .select({ userId: signIns.userId })
        .from(signIns)
        .where(and(eq(signIns.providerId, providerId), eq(signIns.accountId, accountId)));
      return row?.userId ?? null;
    },
    async forgetSignIns(providerId) {
      const rows = await db
        .delete(signIns)
        .where(eq(signIns.providerId, providerId))
        .returning({ id: signIns.id });
      return rows.length;
    },
    async consents(userId) {
      const rows = await db
        .select(consentColumns)
        .from(consents)
        .where(eq(consents.userId, userId))
        .orderBy(desc(consents.createdAt), desc(consents.id));
      return rows.map((row) => consentOf(row, userId));
    },
    async consent(userId, clientId) {
      const [row] = await db
        .select(consentColumns)
        .from(consents)
        .where(and(eq(consents.userId, userId), eq(consents.clientId, clientId)));
      return row ? consentOf(row, userId) : null;
    },
    async addConsent(userId, clientId, at) {
      const [row] = await db
        .insert(consents)
        .values({ id: uuidv7(), userId, clientId, scopes: [], createdAt: at, updatedAt: at })
        .returning(consentColumns);
      return consentOf(row!, userId);
    },
    async clientName(clientId) {
      const [row] = await db
        .select({ name: clients.name })
        .from(clients)
        .where(eq(clients.clientId, clientId));
      return row?.name ?? null;
    },
    async clientRedirects(clientId) {
      const [row] = await db
        .select({ redirectUris: clients.redirectUris })
        .from(clients)
        .where(eq(clients.clientId, clientId));
      return row ? [...row.redirectUris] : null;
    },
    async clients(clientIds) {
      if (!clientIds.length) return [];
      const rows = await db
        .select({
          clientId: clients.clientId,
          name: clients.name,
          softwareId: clients.softwareId,
          redirectUris: clients.redirectUris,
        })
        .from(clients)
        .where(inArray(clients.clientId, clientIds));
      return rows.map((row) => ({
        clientId: row.clientId,
        name: row.name ?? null,
        softwareId: row.softwareId ?? null,
        redirectUris: [...row.redirectUris],
      }));
    },
  };

  return accounts;
}
