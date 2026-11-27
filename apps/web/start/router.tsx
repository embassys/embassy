import { createAppRouter } from './create-router';
import { routeTree } from './routeTree.gen';

/** The server's own app: the pages in `routes/`. */
export function getRouter() {
  return createAppRouter(routeTree);
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
