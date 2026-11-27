import { createFileRoute } from '@tanstack/react-router';
import { GuidePage, guideQuery, type GuideSearch } from '../../admin/guide';
import { prefetch } from '../../queries';

/** A connector's setup guide; a connect or a check comes back here with what it said. */
export const Route = createFileRoute('/_workspace/admin/$connector')({
  loader: ({ context, params }) => prefetch(context, () => [guideQuery(params.connector)]),
  component: Guide,
});

function Guide() {
  const { connector } = Route.useParams();
  const search = Route.useSearch() as GuideSearch;
  return <GuidePage key={connector} connector={connector} search={search} />;
}
