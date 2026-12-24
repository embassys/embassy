# Embassy on Cloudflare

The Worker uses D1 and requires Workers Paid. The deploy button provisions the database, asks for the secret and runs the deploy script. Store the random secret securely. Open `/app/setup` after deployment and enter it again.

For a manual installation use Node 24 and `npm ci`. Run `npx wrangler d1 create embassy`, set its ID in `wrangler.jsonc` and use `npx wrangler secret put EMBASSY_SECRET` with a random password of at least 32 characters. Run `npm run deploy`. It applies migrations before uploading the Worker. Keep the DB binding and secret when upgrading.

For local development copy `.dev.vars.example` to `.dev.vars`, set a local secret, run `npx wrangler d1 migrations apply DB --local` and then `npm run dev`.

The GitHub Actions workflow checks for stable releases daily. Set the repository variable `EMBASSY_AUTO_UPDATE=false` to opt out. Run Update Embassy manually from Actions to update on demand.
