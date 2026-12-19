import type { AdminData } from '@embassys/contracts';
import { Section } from './shared';

/** How to update, for every way of deploying (docs/updating.md). */
export const UPDATING_URL = 'https://github.com/embassys/embassy/blob/main/docs/updating.md';

/**
 * What the page says about this server's version (D147). Only a server listed
 * on a central learns the latest release, so an unlisted one is told how to.
 */
export function summary(data: Pick<AdminData, 'updates' | 'federation' | 'centralName'>): string {
  const { running, latest, minimum, state } = data.updates;
  if (state === 'required')
    return `This server runs ${running}, below the minimum of ${minimum}. Other servers refuse it until it updates to ${latest ?? minimum}.`;
  if (state === 'available') return `This server runs ${running}. ${latest} is out.`;
  if (state === 'current') return `This server runs ${running}, the latest release.`;
  if (!data.federation)
    return data.centralName
      ? `This server runs ${running}. List it on ${data.centralName} above to hear when a new release is out.`
      : `This server runs ${running}.`;
  return `This server runs ${running}. ${data.centralName ?? 'Central'} didn’t say what the latest release is.`;
}

export function Updates({ data }: { data: AdminData }) {
  const { state, action } = data.updates;
  // The deployment's page that starts its update (D179), while there is one to run.
  if (action && (state === 'available' || state === 'required'))
    return (
      <Section id="updates" title="Updates">
        <div className="pane form account">
          <p>{summary(data)}</p>
          <div className="acts-row">
            <a className="b primary" href={action.url} target="_blank" rel="noopener noreferrer">
              Update now
            </a>
          </div>
          <p className="note">{action.steps}</p>
        </div>
      </Section>
    );
  return (
    <Section id="updates" title="Updates">
      <div className="pane form account">
        <p>{summary(data)}</p>
        <p className="note">
          Deployed with a button: in your copy of the repository on GitHub, open Actions, choose
          Update Embassy and Run workflow. Your host deploys the update as it deploys any change. A
          copy made from 0.16.0 on also updates by itself every day, unless its repository variable
          EMBASSY_AUTO_UPDATE is false; an older copy does every Monday once it is true. Deployed
          another way: see{' '}
          <a href={UPDATING_URL} target="_blank" rel="noreferrer">
            how to update
          </a>
          .
        </p>
      </div>
    </Section>
  );
}
