// Shared by page-snapshot.js, which fetches as the page (its cache, its blob: URLs), and by
// page-build.js, which fetches as the extension (files other sites do not share with the page).

// Resolves to { type, data }, with the data in base64, or to null.
async function fetchFile(url, options) {
  const response = await fetch(url, { cache: 'force-cache', signal: AbortSignal.timeout(20000), ...options });
  if (!response.ok) return null;
  const blob = await response.blob();
  if (blob.size > 45e6) return null; // does not fit in an extension message
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return { type: response.headers.get('content-type') ?? blob.type, data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
}
