# Deploy Embassy on Google Cloud Run

Embassy will run on Cloud Run with its own Cloud SQL Postgres database, which costs about $10 a month. It takes about fifteen minutes, mostly waiting for Google.

## Pick a project

Pick or create the Google Cloud project Embassy runs in. It needs billing turned on.

<walkthrough-project-setup billing="true"></walkthrough-project-setup>

## Deploy

Copy this command to the terminal with its button and press Enter:

```bash
bash scripts/cloud-run/deploy.sh <walkthrough-project-id/>
```

If Cloud Shell asks to authorize, click **Authorize**. The script asks for a region and for the deploy secret: press Enter and it makes one and shows it once, to save in your password manager, or paste a password of 32 or more characters from your password manager (it is not shown). If Google is slow or busy, the script waits and tries again by itself.

## Set it up

Open the address the script printed at the end. Paste the deploy secret, check the address and create your account, which becomes the admin. The admin page then guides you through Google, invites and email.

To update Embassy later, open this page again and run the same command.
