import { Signer } from '@aws-sdk/rds-signer';

/**
 * The Aurora cluster the CloudFormation template creates: an express cluster,
 * reached through Aurora's internet access gateway with IAM authentication.
 */
export interface Cluster {
  /** The cluster's writer endpoint. */
  host: string;
  region: string;
  /** The database user; express clusters sign in their admin user with IAM. */
  user: string;
  database: string;
}

export const NO_CLUSTER =
  'No database: set DATABASE_HOST and DATABASE_REGION to the Aurora cluster. The CloudFormation template sets both.';

/** Reads the cluster from the environment the template sets. */
export function clusterFromEnv(env: Record<string, string | undefined>): Cluster | null {
  const host = env.DATABASE_HOST;
  const region = env.DATABASE_REGION || env.AWS_REGION;
  if (!host || !region) return null;
  return {
    host,
    region,
    user: env.DATABASE_USER || 'postgres',
    database: env.DATABASE_NAME || 'postgres',
  };
}

/** The connection string, without a password: TLS checked against the host name. */
export function clusterUrl({ host, user, database }: Cluster): string {
  return `postgres://${encodeURIComponent(user)}@${host}:5432/${encodeURIComponent(database)}?sslmode=verify-full`;
}

/**
 * A fresh IAM authentication token for each new connection, signed with the
 * function's role. Tokens last 15 minutes; an open connection outlives them.
 */
export function tokenPassword(
  { host, region, user }: Cluster,
  signer = new Signer({ hostname: host, port: 5432, username: user, region }),
): () => Promise<string> {
  return () => signer.getAuthToken();
}
