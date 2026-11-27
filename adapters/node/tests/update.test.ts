/** Where Update now goes on Render (D179). */
import { expect, test } from 'vite-plus/test';
import { renderUpdate } from '../src/update.ts';

test("Render's own service page, or a copy's workflow, unless EMBASSY_UPDATE_URL says", () => {
  expect(renderUpdate({})).toBeNull();
  expect(
    renderUpdate({ RENDER_SERVICE_ID: 'srv-abc123', RENDER_GIT_REPO_SLUG: 'embassys/embassy' }),
  ).toEqual({
    url: 'https://dashboard.render.com/web/srv-abc123',
    steps: expect.stringContaining('Manual Deploy'),
  });
  expect(
    renderUpdate({ RENDER_SERVICE_ID: 'srv-abc123', RENDER_GIT_REPO_SLUG: 'ada/embassy' })?.url,
  ).toBe('https://github.com/ada/embassy/actions/workflows/update.yml');
  expect(renderUpdate({ RENDER_SERVICE_ID: '../x' })).toBeNull();
  expect(
    renderUpdate({ RENDER_SERVICE_ID: 'srv-abc123', EMBASSY_UPDATE_URL: 'https://example.com' }),
  ).toBeNull();
});
