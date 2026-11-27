/** Where the Docker image's admin page sends Update now on Render (D179). */
import { copyUpdate, type UpdateLink } from '@embassys/server';

/**
 * Where the admin page's Update now button goes on Render (D179), whose
 * service names itself in the environment: the copy's Update Embassy
 * workflow, or the service's page when it builds Embassy's own repository.
 * `EMBASSY_UPDATE_URL` names another page, as the Cloud Run script does.
 */
export function renderUpdate(env: Record<string, string | undefined>): UpdateLink | null {
  const service = env.RENDER_SERVICE_ID;
  if (env.EMBASSY_UPDATE_URL || !service || !/^srv-[a-z0-9]+$/.test(service)) return null;
  return (
    copyUpdate(env.RENDER_GIT_REPO_SLUG) ?? {
      url: `https://dashboard.render.com/web/${service}`,
      steps:
        'On Render, choose Manual Deploy, then Deploy latest commit. Render builds the latest release and switches to it in a few minutes.',
    }
  );
}
