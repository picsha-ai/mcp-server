// upload_asset PUTs the file to a presigned S3 URL and then registers it with
// POST /assets by its S3 key, which has to be read off that URL.

/**
 * The S3 key a presigned URL points at: its path, decoded.
 *
 * A URL path is percent-encoded and the key is not: `my photo.jpg` travels as
 * `my%20photo.jpg`. Sent undecoded, the API looked for a file whose name
 * contains a literal `%20` and the registration failed.
 */
export function s3KeyFromPresignedUrl(url: string): string {
    const path = new URL(url).pathname.substring(1);
    try {
        return decodeURIComponent(path);
    } catch {
        return path; // not valid encoding: keep it as it is
    }
}
