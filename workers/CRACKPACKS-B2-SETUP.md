# Crackpacks Backblaze B2 gateway

This Worker is dedicated to the private Backblaze bucket named `crackpacks`.
It does not use the separate `ludden-media` bucket or any other Ludden project.

## Endpoints

- `GET /health` — deployment check
- `GET /api/list?prefix=...` — list object names and metadata
- `GET /file/<object-name>` — stream a private B2 object through the Worker
- `POST /api/upload` — upload a multipart form with a `file` field; optional `path` field
- `DELETE /api/delete?name=...` — delete the latest matching object version

Uploads and deletes require `Authorization: Bearer <ADMIN_TOKEN>`. File reads and listing are public so the static Crackpacks page can display media without exposing B2 credentials. The bucket itself remains private.

## Deploy

Run from the repository root with Wrangler installed and authenticated to the Cloudflare account:

```sh
npx wrangler deploy --config wrangler-crackpacks.toml
```

Wrangler will publish a `workers.dev` URL. In the Worker settings, add these secrets:

- `B2_KEY_ID` — the application key ID for the bucket-scoped `crackpacks` key
- `B2_APPLICATION_KEY` — the matching application key secret
- `ADMIN_TOKEN` — a long random token used only by the administrator for uploads/deletes

The bucket name is already configured in `wrangler-crackpacks.toml`. Do not put any of these secrets in the website's HTML/JavaScript or commit them to Git.

You can also set the secrets with Wrangler:

```sh
npx wrangler secret put B2_KEY_ID --config wrangler-crackpacks.toml
npx wrangler secret put B2_APPLICATION_KEY --config wrangler-crackpacks.toml
npx wrangler secret put ADMIN_TOKEN --config wrangler-crackpacks.toml
```

## Smoke test

Open `https://<worker-name>.<account-subdomain>.workers.dev/health`. It should return:

```json
{"ok":true,"service":"crackpacks-b2"}
```

Then test `GET /api/list`. It should return an empty `items` array until objects are uploaded.

## Security / scope

- Never use an account-wide Backblaze master key here.
- Keep the Backblaze bucket private.
- Keep the admin token out of the public website; it belongs in a private admin environment only.
- CORS is limited to `https://ludden.uk` and `https://www.ludden.uk`.
- This Worker is not yet wired into the Crackpacks page: deploy it first, then use its final `workers.dev` URL as the page's API base.
