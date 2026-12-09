# @repairos/storage

Private object storage for device photos and signatures, plus the image pipeline. Browsers only ever get
short-lived signed URLs; buckets are never public.

| Adapter | Use |
|---|---|
| `S3StorageProvider` | production: Cloudflare R2 (or AWS S3 / MinIO) via `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (SigV4 presigning is worth the SDK) |
| `LocalDiskStorageProvider` | development/test: files in `<repo>/.storage/` (gitignored), HMAC-signed expiring URLs that an API route verifies |

## Public API

```ts
import {
  loadStorageConfig, createStorageProvider, LOCAL_STORAGE_ROUTE,   // config; production requires s3 + keys
  type StorageProvider, type PresignedUpload, type ObjectHead, StorageError,
  S3StorageProvider, r2Endpoint, LocalDiskStorageProvider,
  // keys (never from user file names) and the tenant guard
  ticketPhotoKeys, buildTicketObjectKey, parseTicketObjectKey, keyBelongsTo, assertSafeKey,
  // image pipeline (sharp)
  processImage, detectImageType, heicSupported, exifHasGps, ImageRejectedError,
  ACCEPTED_UPLOAD_CONTENT_TYPES, DEFAULT_MAX_UPLOAD_BYTES,
} from '@repairos/storage';
```

`StorageProvider`: `createUploadUrl({ key, contentType, contentLength, maxBytes, expiresInSeconds })`,
`createDownloadUrl({ key, expiresInSeconds, downloadFileName })`, `head(key)`, `delete(key)`, `put(key, body, type)`,
`get(key, maxBytes)`.

## Photo upload flow (for the API)

1. `POST /tickets/:id/photos/upload-url` with `{ contentType, size }`: check the ticket belongs to the active shop,
   `contentType ∈ ACCEPTED_UPLOAD_CONTENT_TYPES`, `size ≤ config.maxUploadBytes`. `keys = ticketPhotoKeys(shopId,
   ticketId)`; return `createUploadUrl({ key: keys.upload, contentType, contentLength: size, maxBytes })` + `keys.id`.
   The browser PUTs the file with exactly the returned `headers`.
2. `POST /tickets/:id/photos` with `{ id }`: rebuild the keys from the id (`ticketPhotoKeys(shopId, ticketId, 'webp',
   id)`; never accept a key from the client), `get(keys.upload, maxUploadBytes)`, `processImage(buffer)`,
   `put(keys.image, …)`, `put(keys.thumbnail, …)`, `delete(keys.upload)`, store an Attachment row with width, height,
   bytes, sha256 (dedupe) and the original file name only as display text. `ImageRejectedError` → 422 with its code.
3. Show photos with `createDownloadUrl` (5 min default) after checking `keyBelongsTo(key, shopId)`.
4. Orphaned `*.upload` objects (abandoned uploads): R2 lifecycle rule "delete objects with suffix .upload after 1 day"
   is not possible by suffix, so run a daily job that lists `shops/` and deletes `.upload` objects older than a day
   (or put uploads under a separate `uploads/` prefix with a lifecycle rule; decide in the API story).

Upload limits: S3/R2 presigned PUTs sign `Content-Type` and the exact `Content-Length`, so the bucket rejects a
different type or size (R2 has no POST policy with `content-length-range`). Local disk enforces both on write. The
real type is still checked by magic bytes in `processImage`.

### Local disk route (API, dev only)

`GET|HEAD|PUT ${LOCAL_STORAGE_ROUTE}/*key`: `const v = provider.verifyRequest(key, req.query, req.method)`; PUT →
`provider.writeUpload(v, rawBody, req.headers['content-type'])`; GET → `provider.readForDownload(v)` and send with
`Content-Type`, `Content-Disposition`, `X-Content-Type-Options: nosniff`. `StorageError` codes: BAD_SIGNATURE/EXPIRED
→ 403, TOO_LARGE → 413, BAD_CONTENT_TYPE → 415, INVALID_KEY → 400.

## Image pipeline

`processImage(buffer, { maxInputBytes, maxInputPixels, maxDimension = 2048, thumbnailSize = 320, format = 'webp' | 'jpeg' })`:

- real type from magic bytes (JPEG, PNG, WebP, HEIC detected); everything else → `UNSUPPORTED_TYPE`
- size and pixel limits (decompression bombs) → `TOO_LARGE` / `TOO_MANY_PIXELS`; unreadable → `CORRUPT`
- auto-rotate by EXIF orientation, convert to sRGB, then write **no** metadata (EXIF incl. GPS, XMP, IPTC, ICC); the
  output is re-checked and the function throws if any metadata survived
- re-encode (WebP default, JPEG with transparency flattened on white), thumbnail, width/height/bytes/SHA-256 for both,
  plus what the source carried (`hadGps`, `hadExif`, `orientation`, source SHA-256)

**HEIC:** the prebuilt `sharp` binaries ship libheif with AV1 (AVIF) only; HEVC decoding is patent-encumbered and not
included, so `heicSupported()` is false here and HEIC uploads get `HEIC_UNSUPPORTED`. In practice iOS Safari and
Chrome convert HEIC to JPEG when the file input accepts only `image/jpeg,image/png,image/webp` (do this in the web
upload control). Options if shops still send HEIC: a custom libvips build with libde265, or converting on the client.

## Environment

See `.env.example` → "File storage": `STORAGE_PROVIDER` (local | s3), `STORAGE_MAX_UPLOAD_BYTES`,
`STORAGE_SIGNING_SECRET`, `STORAGE_LOCAL_DIR`, `STORAGE_PUBLIC_BASE_URL`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID` or `S3_ENDPOINT`, `S3_REGION` (default `auto`), `S3_FORCE_PATH_STYLE`.
Production requires `s3` with bucket and keys; `local` is refused outside development/test.

## Bucket CORS (R2 / S3)

The bucket stays private (signed URLs only), but the web app loads print images (shop logo, signatures on the
intake receipt) and photo thumbnails from signed URLs in the browser, so the bucket needs a CORS rule allowing
**GET and HEAD from the web origin** (`APP_URL`, e.g. `https://app.repairos.com`; add the staging origin too).
Cloudflare dashboard → R2 → bucket → Settings → CORS policy:

```json
[{ "AllowedOrigins": ["https://app.repairos.com"], "AllowedMethods": ["GET", "HEAD"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 3600 }]
```

No PUT/POST/DELETE: uploads go through the API, never straight from the browser. The local-disk adapter serves files
same-origin through the API (`/api/files/local`), so it needs nothing.

## Manual sandbox checklist (Cloudflare R2)

1. Create a private bucket (e.g. `repairos-staging`); R2 API token with Object Read & Write on that bucket only.
   Set `STORAGE_PROVIDER=s3`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID`.
2. Bucket CORS: allow `PUT, GET, HEAD` from the web origin(s), headers `content-type`, max age 3600.
3. From a script: `createUploadUrl` → `curl -X PUT -H "Content-Type: image/jpeg" --data-binary @photo.jpg "<url>"` → 200.
   Same URL with `Content-Type: image/png` → 403 (signature mismatch); a different-size file → 403.
4. Wait past `expiresInSeconds` → 403 `Request has expired`.
5. `head` returns the size/type; `createDownloadUrl` opens in a browser; with `downloadFileName` it downloads.
6. `get` + `processImage` on a phone photo with location on: `source.hadGps === true`, and
   `exiftool <output>` shows no GPS/EXIF. `delete` → `head` returns null.
7. Confirm the bucket has no public access (R2 → Settings → Public access: disabled; no r2.dev subdomain).

## Scripts

`pnpm build` · `pnpm typecheck` · `pnpm lint` · `pnpm test` (S3 HTTP mocked through the SDK's request handler).
