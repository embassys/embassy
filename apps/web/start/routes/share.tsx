import { createFileRoute } from '@tanstack/react-router';
import { SharePage } from '../../app/pages/Share';

/**
 * A share link's page: the token is in the address's fragment, which only the
 * browser sees, and the recipient has no account, so it renders there alone.
 */
export const Route = createFileRoute('/share')({ ssr: false, component: SharePage });
