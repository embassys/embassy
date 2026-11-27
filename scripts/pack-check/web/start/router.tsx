import { createAppRouter } from '@embassys/web/router';
import { routeTree } from './routeTree.gen';

/** The app with the deployment's brand and a place of its own in the header. */
export function getRouter() {
  return createAppRouter(routeTree, {
    brand: { name: 'Acme Embassy' },
    nav: [{ to: '/app/billing', label: 'Billing' }],
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
