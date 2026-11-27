import "dotenv/config";

const supabaseUrl = process.env.SUPABASE_URL?.replace(/\/+$/, "");
const storageKey =
  process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const bucketName =
  process.env.SUPABASE_STORAGE_BUCKET || "pghub-listing-images";
const maximumImageSize = 4 * 1024 * 1024;

if (!supabaseUrl || !storageKey || /(?:your_|replace_)/i.test(storageKey)) {
  throw new Error(
    "Set SUPABASE_URL and a valid server-only SUPABASE_SECRET_KEY before setup.",
  );
}
if (!/^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/i.test(bucketName)) {
  throw new Error("SUPABASE_STORAGE_BUCKET must be a valid bucket identifier.");
}

const headers = {
  apikey: storageKey,
  Authorization: `Bearer ${storageKey}`,
};
const bucketUrl = `${supabaseUrl}/storage/v1/bucket/${encodeURIComponent(bucketName)}`;
let response = await fetch(bucketUrl, {
  headers,
  signal: AbortSignal.timeout(8000),
});

if (response.status === 404) {
  response = await fetch(`${supabaseUrl}/storage/v1/bucket`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: bucketName,
      name: bucketName,
      public: true,
      file_size_limit: maximumImageSize,
      allowed_mime_types: ["image/jpeg", "image/png", "image/webp"],
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 409) {
    response = await fetch(bucketUrl, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
  }
}

if (!response.ok) {
  throw new Error(`Supabase Storage setup failed (HTTP ${response.status}).`);
}

const bucket = await response.json();
if (bucket.public !== true) {
  throw new Error(
    `The existing "${bucketName}" bucket must allow public reads for listing photos.`,
  );
}

console.log(`Supabase Storage bucket "${bucketName}" is ready.`);
