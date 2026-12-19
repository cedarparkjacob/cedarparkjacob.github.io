# Ludden /upload setup

The static page is deployed at `https://ludden.uk/upload/`. It calls a separate Cloudflare Worker so Backblaze credentials never appear in GitHub Pages or browser code.

## 1. Deploy the Worker

Create a Worker named `ludden-upload` in the Cloudflare account that owns the existing `luddenjacob.workers.dev` subdomain. Paste the contents of `workers/upload-worker.js` into the Worker editor and deploy it.

The Worker endpoint is expected to be:

`https://ludden-upload.luddenjacob.workers.dev`

If Cloudflare assigns a different workers.dev hostname, update the `API` constant in `upload/index.html`.

## 2. Add Worker secrets / variables

In Worker Settings > Variables and Secrets, add these as secrets (except the endpoint and bucket, which may be ordinary variables):

- `GOOGLE_CLIENT_ID` — OAuth 2.0 Web client ID.
- `B2_KEY_ID` — a dedicated Backblaze application key ID.
- `B2_SECRET` — its application key secret.
- `B2_BUCKET` — the bucket name.
- `B2_ENDPOINT` — the bucket's S3 endpoint hostname, e.g. `s3.us-west-004.backblazeb2.com` (use the actual endpoint shown in your Backblaze account).

Create a dedicated Backblaze application key restricted to the target bucket. Give it list, read, write, and delete capabilities only if you want the page's browse/delete controls. Do not use the master application key.

## 3. Configure Google authentication

In Google Cloud Console, create an OAuth 2.0 Client ID of type **Web application**. Add this Authorized JavaScript origin:

`https://ludden.uk`

Copy the client ID into the Worker secret `GOOGLE_CLIENT_ID` and the `GOOGLE_CLIENT_ID` constant in `upload/index.html`.

The Worker validates the Google ID token with Google's tokeninfo endpoint and independently enforces the exact allowlisted email `luddenjacob@gmail.com`. A client-side email check is not the security boundary.

## 4. Configure Backblaze bucket CORS

Because browser uploads go directly to B2 using short-lived signed URLs, add a CORS rule to the bucket:

- Allowed origin: `https://ludden.uk`
- Allowed methods: `PUT`, `GET`, `HEAD`
- Allowed headers: `*`
- Expose headers: `ETag`

## 5. Public file URLs

The page's Copy URL helper currently uses the placeholder public download base `https://f005.backblazeb2.com/file/SET_PUBLIC_BUCKET_NAME/`. Replace the host and bucket name with the actual public download URL for your bucket, or change the helper if the bucket is private and you later add a signed-download endpoint.

## Notes and limits

- Browser-to-B2 uploads use presigned PUT requests, so the file body does not pass through a Cloudflare Worker. Single-request uploads are suitable for files up to the B2 S3 API's single PUT limit; large multi-gigabyte files should use multipart upload. This first version does not yet implement multipart/resume.
- Remote URL transfer is limited to 5 GB and requires a public direct-download URL with a known Content-Length. It follows a limited number of redirects and rejects obvious private/local network addresses. Sites requiring cookies, login, JavaScript playback, or custom headers may not work.
- The remote transfer streams through the Worker and may be subject to Cloudflare Worker execution/runtime limits. Test with representative file sizes before relying on very large transfers.
- The file browser lists files/folders, copies public URLs, and deletes files. It does not yet rename files.
- The page only exposes the upload tool; it does not add a link to the public Ludden homepage.
