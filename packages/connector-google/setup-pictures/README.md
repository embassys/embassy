# Setup screenshots

Screenshots of the Google Cloud Console for the admin page's Google wizard, one per step in `src/setup.ts`, with the place to click marked.

- Take them on the Google test account, in a new project, at 1280 px wide, light mode.
- Crop to the part of the page the step is about, mark the button or field with a 3 px red outline, and blur email addresses, project numbers and secrets.
- Save as WebP (quality 80), named after the step ID, for example `client.webp`, and describe each in `pictures.json`.
- Run `pnpm --filter @embassys/connector-google pictures`, which writes `src/setup-pictures.ts`.

Retake a screenshot when Google changes the page, and update the step's text with it.
