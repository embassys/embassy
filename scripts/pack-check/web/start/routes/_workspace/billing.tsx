import { PageTitle, useBrand, useReady } from '@embassys/web/app';
import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/_workspace/billing')({ component: Billing });

/** A page of the deployment's own, inside the app's header, with the app's session. */
function Billing() {
  const { me } = useReady();
  const brand = useBrand();
  return (
    <PageTitle kind="plain" title={`Billing for ${me.display_name}`}>
      <p>{brand.name}</p>
    </PageTitle>
  );
}
