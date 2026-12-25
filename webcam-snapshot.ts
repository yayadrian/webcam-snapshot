/// <reference lib="dom" />

import { join } from "@std/path";
import { handleYouTubeSnapshot, initYouTubeSnapshots } from "./youtube-snapshot.ts";
import { GIF_CONFIG, gifFilterComplex } from "./gif-config.ts";
import { getEgressProxy, isBlockedIpAddress, proxiedFfmpegOptions, resolvePublicAddress, toFfmpegUrl } from "./egress-proxy.ts";

interface Console {
    log(...data: unknown[]): void;
    error(...data: unknown[]): void;
}

// Configure environment variables
const PORT = parseInt(Deno.env.get("PORT") || "3000");
const PUBLIC_URL = Deno.env.get("PUBLIC_URL") || `http://localhost:${PORT}`;

// CORS: Allow any yayproject.com domain (including subdomains)
export function getAllowedOrigin(request: Request): string | null {
    const origin = request.headers.get("Origin");
    if (!origin) return null;
    try {
        const url = new URL(origin);
        if (url.hostname === "yayproject.com" || url.hostname.endsWith(".yayproject.com")) {
            return origin;
        }
    } catch {
        // Invalid origin URL
    }
    return null;
}

export function corsHeaders(request: Request): Record<string, string> {
    const allowedOrigin = getAllowedOrigin(request);
    if (!allowedOrigin) return {};
    return {
        "Access-Control-Allow-Origin": allowedOrigin,
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Vary": "Origin",
    };
}

export function addCorsHeaders(response: Response, request: Request): Response {
    const headers = corsHeaders(request);
    if (Object.keys(headers).length === 0) return response;
    const newHeaders = new Headers(response.headers);
    for (const [key, value] of Object.entries(headers)) {
        newHeaders.set(key, value);
    }
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
    });
}

const SNAPSHOTS_DIR = "snapshots";
const YOUTUBE_SNAPSHOTS_DIR = "youtube-snapshots";
const MIN_JPEG_WIDTH = 16;
const MAX_JPEG_WIDTH = 1920;

/**
 * Read the requested JPEG width. `w` and `scale` remain supported as aliases
 * for clients that already send them. An omitted width preserves the source
 * resolution.
 */
export function getJpegWidth(url: URL): number | null | undefined {
    const value = url.searchParams.get("width") ??
        url.searchParams.get("w") ??
        url.searchParams.get("scale");

    if (value === null) return undefined;
    if (!/^\d+$/.test(value)) return null;

    const width = Number(value);
    if (width < MIN_JPEG_WIDTH || width > MAX_JPEG_WIDTH) return null;
    return width;
}

export function jpegScaleFilter(width: number): string {
    return `scale=${width}:-2`;
}

export function buildJpegFfmpegArgs(inputPath: string, outputPath: string, jpegWidth?: number): string[] {
    const args = [
        '-loglevel', 'info',
        '-i', inputPath
    ];
    if (jpegWidth !== undefined) {
        args.push('-vf', jpegScaleFilter(jpegWidth));
    }
    args.push(
        '-vframes', '1',
        '-f', 'image2',
        '-y',
        outputPath
    );
    return args;
}

export function createImageResponse(file: Uint8Array<ArrayBuffer>, filename: string): Response {
    const contentType = filename.endsWith('.gif') ? 'image/gif' : 'image/jpeg';
    return new Response(file, {
        headers: {
            'Content-Type': contentType,
            'Content-Length': String(file.byteLength)
        }
    });
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".home.arpa"];

/**
 * Validate the `url` given to the webcam routes before it reaches ffmpeg.
 * Returns the normalised URL to use, or null when it must be refused: anything
 * that is not http(s), URLs containing a login, and hosts that are literally loopback, private,
 * link-local or `localhost`-style (including single-label names such as
 * `redis`, which only resolve on an internal network).
 *
 * This looks at the URL as written only. What the name resolves to, and where
 * redirects and playlist entries lead, is checked by `isPublicWebcamHost` and
 * then enforced on every connection by the egress proxy ffmpeg runs behind.
 */
export function validateWebcamUrl(value: string): string | null {
    let parsed: URL;
    try {
        parsed = new URL(value);
    } catch {
        return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null; // the egress proxy does not pass logins on

    // The URL parser lower-cases the host and rewrites every IPv4 spelling
    // (decimal, hex, octal, short forms) as a dotted quad.
    // A trailing dot is dropped from the URL itself, not just for the checks.
    if (parsed.hostname.endsWith(".")) parsed.hostname = parsed.hostname.slice(0, -1);
    const host = parsed.hostname;
    if (!host || host.endsWith(".")) return null;

    if (host.startsWith("[")) {
        return isBlockedIpAddress(host.slice(1, -1)) ? null : parsed.href;
    }

    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
        return isBlockedIpAddress(host) ? null : parsed.href;
    }

    if (!host.includes(".")) return null; // localhost and other single-label names
    if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;

    return parsed.href;
}

/**
 * Does the host of an already validated webcam URL resolve only to public
 * addresses? Lets the handler answer 400 up front; the egress proxy repeats
 * the check on the connections ffmpeg actually makes.
 */
export async function isPublicWebcamHost(validatedUrl: string): Promise<boolean> {
    const host = new URL(validatedUrl).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    return await resolvePublicAddress(host) !== null;
}

const INVALID_WEBCAM_URL_MESSAGE = 'url must be an http or https URL with a public host and no username or password';

// Protocols ffmpeg may use while reading the stream: plain HTTP only (`tcp`
// carries it, `crypto` decrypts AES-encrypted HLS segments). ffmpeg sends that
// HTTP to the egress proxy, which makes the real, checked connections and
// speaks TLS on its behalf. Leaving out `https`, `tls`, `httpproxy` and `file`
// means nothing a hostile URL, redirect or playlist names can make ffmpeg
// connect anywhere by itself or read local files.
export const FFMPEG_INPUT_PROTOCOL_WHITELIST = 'http,tcp,crypto';

// Stream formats ffmpeg may detect: HLS, plus self-contained containers and
// elementary streams. Formats that are lists of other URLs to open (other
// than HLS) are left out, so the protocol rules above are the whole story.
export const FFMPEG_INPUT_FORMAT_WHITELIST = [
    'hls', 'mpegts', 'mov', 'aac', 'mp3', 'webvtt',       // HLS and what its segments contain
    'mpeg', 'matroska', 'flv', 'live_flv', 'avi', 'ogg', 'asf',   // other containers
    'mpjpeg', 'mjpeg', 'jpeg_pipe', 'png_pipe',           // MJPEG cameras and still images
    'h264', 'hevc', 'mpegvideo',                          // raw video streams
].join(',');

export function buildCaptureFfmpegArgs(videoSrc: string, outputPath: string): string[] {
    // https URLs are handed over in the plain-http form the egress proxy undoes
    const input = toFfmpegUrl(videoSrc);
    if (!input) throw new Error('Stream URL must be http or https');
    return [
        '-loglevel', 'info',
        // Input options: they apply to the stream only
        '-protocol_whitelist', FFMPEG_INPUT_PROTOCOL_WHITELIST,
        '-format_whitelist', FFMPEG_INPUT_FORMAT_WHITELIST,
        // 30 second network I/O timeout
        '-rw_timeout', '30000000',
        '-i', input,
        '-t', String(GIF_CONFIG.duration),
        '-c', 'copy',            // Copy codec, no re-encoding
        '-fs', '200M',           // Stop if the segment grows far beyond a few seconds of video
        '-y',
        outputPath
    ];
}

// Longest a single ffmpeg run may take before it is stopped
const CAPTURE_TIMEOUT_MS = 60_000;

/**
 * Run a command, killing it once the deadline passes. ffmpeg's I/O timeout
 * restarts on every read, so a slow source could otherwise hold it open for
 * ever; SIGKILL because it can put off acting on SIGTERM.
 */
export async function runWithDeadline(command: Deno.Command, deadlineMs: number): Promise<{ success: boolean; stderr: string }> {
    const child = command.spawn();
    const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }, deadlineMs);
    try {
        const [status, stderr] = await Promise.all([child.status, new Response(child.stderr).text()]);
        return { success: status.success, stderr };
    } finally {
        clearTimeout(timer);
    }
}

// Filenames this service generates. Only these are listed on the homepage.
const SNAPSHOT_TIMESTAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z`;
const WEBCAM_SNAPSHOT_FILENAME = new RegExp(`^snapshot-${SNAPSHOT_TIMESTAMP}\\.(jpg|gif)$`);
const YOUTUBE_SNAPSHOT_FILENAME = new RegExp(`^youtube-[A-Za-z0-9_-]{11}-${SNAPSHOT_TIMESTAMP}\\.(jpg|gif)$`);

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Get current working directory
const CURRENT_DIR = Deno.cwd();
// Create absolute path for snapshots
const SNAPSHOTS_PATH = join(CURRENT_DIR, SNAPSHOTS_DIR);

// Function to take snapshot from video stream
async function takeSnapshot(videoSrc: string, jpegWidth?: number, snapshotsPath: string = SNAPSHOTS_PATH): Promise<{jpgFilename: string, gifFilename: string}> {
    console.log('Loading video stream...', videoSrc);
    
    // Create timestamp for filenames
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const jpgFilename = `snapshot-${timestamp}.jpg`;
    const gifFilename = `snapshot-${timestamp}.gif`;
    
    // Create absolute paths for output files
    const jpgPath = join(snapshotsPath, jpgFilename);
    const gifPath = join(snapshotsPath, gifFilename);
    
    // Temp file for capturing video segment from HLS stream
    const tempVideoPath = join(snapshotsPath, `temp-${timestamp}.ts`);

    try {
        // Step 1: Capture video segment from HLS stream to a temp file
        console.log(`Downloading ${GIF_CONFIG.duration}s video segment from stream...`);
        // The only ffmpeg run that reads from the network: every connection it
        // makes goes through the address-checking proxy.
        const captureFfmpeg = new Deno.Command('ffmpeg', {
            args: buildCaptureFfmpegArgs(videoSrc, tempVideoPath),
            ...proxiedFfmpegOptions(getEgressProxy().url),
            stdin: "null",
            stdout: "null",
            stderr: "piped"
        });

        const captureResult = await runWithDeadline(captureFfmpeg, CAPTURE_TIMEOUT_MS);
        const captureStderr = captureResult.stderr;
        if (!captureResult.success) {
            console.error('FFmpeg capture error:', captureStderr);
            throw new Error('Failed to capture video segment from stream');
        }
        console.log('Video segment captured successfully');

        // Step 2: Extract JPG from the temp file
        console.log('Extracting JPG from captured segment...');
        const jpgFfmpeg = new Deno.Command('ffmpeg', {
            args: buildJpegFfmpegArgs(tempVideoPath, jpgPath, jpegWidth),
            stdin: "null",
            stdout: "null",
            stderr: "piped"
        });

        // Step 3: Generate palette-optimized GIF from the temp file
        console.log('Generating palette-optimized GIF...');
        const gifFfmpeg = new Deno.Command('ffmpeg', {
            args: [
                '-loglevel', 'info',
                '-i', tempVideoPath,
                '-filter_complex', gifFilterComplex(),
                '-y',
                gifPath
            ],
            stdin: "null",
            stdout: "null",
            stderr: "piped"
        });

        // Run JPG and GIF extraction in parallel (both read from local file)
        const [jpgResult, gifResult] = await Promise.all([
            runWithDeadline(jpgFfmpeg, CAPTURE_TIMEOUT_MS),
            runWithDeadline(gifFfmpeg, CAPTURE_TIMEOUT_MS)
        ]);

        if (!jpgResult.success) {
            console.error('FFmpeg JPG error:', jpgResult.stderr);
            throw new Error('Failed to extract JPG snapshot');
        }

        if (!gifResult.success) {
            console.error('FFmpeg GIF error:', gifResult.stderr);
            throw new Error('Failed to generate GIF snapshot');
        }

        console.log('JPG and GIF created successfully');
        return { jpgFilename, gifFilename };
    } catch (error: unknown) {
        if (error instanceof Error) {
            throw new Error(`Failed to process video: ${error.message}`);
        }
        throw new Error('Failed to process video: Unknown error');
    } finally {
        // Clean up temp video file
        try { await Deno.remove(tempVideoPath); } catch { /* ignore */ }
    }
}

// Function to extract frames directly from the input file
async function extractFramesDirectly(videoPath: string, jpgPath: string, gifPath: string, jpegWidth?: number): Promise<void> {
    // Extract JPG directly
    const jpgArgs = [
        '-f', 'mpegts',
        '-i', videoPath
    ];
    if (jpegWidth !== undefined) {
        jpgArgs.push('-vf', jpegScaleFilter(jpegWidth));
    }
    jpgArgs.push(
        '-vframes', '1',
        '-f', 'image2',
        '-y',
        jpgPath
    );
    const jpgExtract = new Deno.Command('ffmpeg', {
        args: jpgArgs,
        stderr: "piped"
    });
    
    const jpgResult = await jpgExtract.output();
    if (!jpgResult.success) {
        const jpgError = new TextDecoder().decode(jpgResult.stderr);
        console.error('Direct JPG extraction error:', jpgError);
        throw new Error('Failed to extract JPG');
    }
    
    // Extract GIF directly
    const gifExtract = new Deno.Command('ffmpeg', {
        args: [
            '-f', 'mpegts',
            '-i', videoPath,
            '-t', String(GIF_CONFIG.duration),
            '-filter_complex', gifFilterComplex(),
            '-y',
            gifPath
        ],
        stderr: "piped"
    });
    
    const gifResult = await gifExtract.output();
    if (!gifResult.success) {
        const gifError = new TextDecoder().decode(gifResult.stderr);
        console.error('Direct GIF extraction error:', gifError);
        throw new Error('Failed to extract GIF');
    }
}

// Clean up old snapshots (keep last 100)
export async function cleanupOldSnapshots(snapshotsPath: string = SNAPSHOTS_PATH) {
    try {
        const files = [];
        for await (const entry of Deno.readDir(snapshotsPath)) {
            if (entry.isFile && entry.name.startsWith('snapshot-')) {
                files.push(entry.name);
            }
        }
        
        // Sort files by creation time (newest first)
        files.sort().reverse();
        
        // Remove all but the latest 100 files
        for (const file of files.slice(100)) {
            await Deno.remove(join(snapshotsPath, file));
        }
    } catch (error: unknown) {
        console.error('Error cleaning up snapshots:', error);
    }
}

// Get recent snapshot pairs (jpg + gif) from both snapshot directories
async function getRecentSnapshots(snapshotsPath: string = SNAPSHOTS_PATH, youtubeSnapshotsDir: string = YOUTUBE_SNAPSHOTS_DIR): Promise<{jpgUrl: string, gifUrl: string, name: string}[]> {
    const jpgs = new Map<string, string>(); // base name -> jpg url
    const gifs = new Map<string, string>(); // base name -> gif url

    // Read webcam snapshots
    try {
        for await (const entry of Deno.readDir(snapshotsPath)) {
            if (!entry.isFile || !WEBCAM_SNAPSHOT_FILENAME.test(entry.name)) continue;
            const base = entry.name.replace(/\.(jpg|gif)$/, '');
            if (entry.name.endsWith('.jpg')) jpgs.set(base, `/images/${entry.name}`);
            if (entry.name.endsWith('.gif')) gifs.set(base, `/images/${entry.name}`);
        }
    } catch { /* directory may not exist */ }

    // Read YouTube snapshots
    try {
        for await (const entry of Deno.readDir(youtubeSnapshotsDir)) {
            if (!entry.isFile || !YOUTUBE_SNAPSHOT_FILENAME.test(entry.name)) continue;
            const base = entry.name.replace(/\.(jpg|gif)$/, '');
            if (entry.name.endsWith('.jpg')) jpgs.set(base, `/youtube-snapshot/images/${entry.name}`);
            if (entry.name.endsWith('.gif')) gifs.set(base, `/youtube-snapshot/images/${entry.name}`);
        }
    } catch { /* directory may not exist */ }

    // Pair up jpgs with their gifs, sorted newest first
    const pairs: {jpgUrl: string, gifUrl: string, name: string}[] = [];
    for (const [base, jpgUrl] of jpgs) {
        const gifUrl = gifs.get(base);
        if (gifUrl) pairs.push({ jpgUrl, gifUrl, name: base });
    }
    pairs.sort((a, b) => b.name.localeCompare(a.name));
    return pairs.slice(0, 24);
}

// The HTTP request handler. Exported so tests can call it without starting a
// server; `snapshotsPath` lets them point it at a temporary directory.
export async function handleWebcamRequest(
    request: Request,
    snapshotsPath: string = SNAPSHOTS_PATH,
    youtubeSnapshotsDir: string = YOUTUBE_SNAPSHOTS_DIR,
): Promise<Response> {
    const url = new URL(request.url);

    // Handle CORS preflight requests
    if (request.method === "OPTIONS") {
        const headers = corsHeaders(request);
        if (Object.keys(headers).length > 0) {
            return new Response(null, { status: 204, headers });
        }
        return new Response(null, { status: 204 });
    }

    // Handle YouTube snapshot requests
    if (url.pathname.startsWith('/youtube-snapshot')) {
        const response = await handleYouTubeSnapshot(request, youtubeSnapshotsDir);
        return addCorsHeaders(response, request);
    }
    
    // Add new redirect endpoint
    if (url.pathname === '/redirect') {
        const videoSrc = url.searchParams.get('url');
        const format = url.searchParams.get('format')?.toLowerCase() || 'jpg';
        const jpegWidth = getJpegWidth(url);

        if (!videoSrc) {
            return addCorsHeaders(new Response('Missing url parameter', { status: 400 }), request);
        }

        if (format !== 'jpg' && format !== 'gif') {
            return addCorsHeaders(new Response('Format must be either jpg or gif', { status: 400 }), request);
        }

        if (jpegWidth === null) {
            return addCorsHeaders(new Response('Width must be an integer between 16 and 1920', { status: 400 }), request);
        }

        const safeVideoSrc = validateWebcamUrl(videoSrc);
        if (!safeVideoSrc || !await isPublicWebcamHost(safeVideoSrc)) {
            return addCorsHeaders(new Response(INVALID_WEBCAM_URL_MESSAGE, { status: 400 }), request);
        }

        try {
            const { jpgFilename, gifFilename } = await takeSnapshot(safeVideoSrc, jpegWidth, snapshotsPath);
            const redirectUrl = `/images/${format === 'jpg' ? jpgFilename : gifFilename}`;

            return addCorsHeaders(new Response(null, {
                status: 302,
                headers: { 'Location': redirectUrl }
            }), request);
        } catch (error: unknown) {
            if (error instanceof Error) {
                return addCorsHeaders(new Response(JSON.stringify({ error: error.message }), {
                    status: 500,
                    headers: { 'Content-Type': 'application/json' }
                }), request);
            }
            return addCorsHeaders(new Response(JSON.stringify({ error: 'Unknown error' }), {
                status: 500,
                headers: { 'Content-Type': 'application/json' }
            }), request);
        }
    }

    // Handle snapshot requests
    if (url.pathname === '/snapshot') {
        const videoSrc = url.searchParams.get('url');
        const jpegWidth = getJpegWidth(url);

        if (!videoSrc) {
            return addCorsHeaders(new Response('Missing url parameter', { status: 400 }), request);
        }

        if (jpegWidth === null) {
            return addCorsHeaders(new Response('Width must be an integer between 16 and 1920', { status: 400 }), request);
        }

        const safeVideoSrc = validateWebcamUrl(videoSrc);
        if (!safeVideoSrc || !await isPublicWebcamHost(safeVideoSrc)) {
            return addCorsHeaders(new Response(INVALID_WEBCAM_URL_MESSAGE, { status: 400 }), request);
        }

        try {
            const { jpgFilename, gifFilename } = await takeSnapshot(safeVideoSrc, jpegWidth, snapshotsPath);
            const jpgUrl = `${PUBLIC_URL}/images/${jpgFilename}`;
            const gifUrl = `${PUBLIC_URL}/images/${gifFilename}`;
            return addCorsHeaders(new Response(JSON.stringify({
                jpgUrl,
                gifUrl
            }), {
                headers: { 'Content-Type': 'application/json' }
            }), request);
        } catch (error: unknown) {
            if (error instanceof Error) {
                return addCorsHeaders(new Response(JSON.stringify({ error: error.message }), {
                    status: 500,
                    headers: { 'Content-Type': 'application/json' }
                }), request);
            }
            return addCorsHeaders(new Response(JSON.stringify({ error: 'Unknown error' }), {
                status: 500,
                headers: { 'Content-Type': 'application/json' }
            }), request);
        }
    }

    // Serve static images
    if (url.pathname.startsWith('/images/')) {
        const filename = url.pathname.replace('/images/', '');
        try {
            const file = await Deno.readFile(join(snapshotsPath, filename));
            return addCorsHeaders(createImageResponse(file, filename), request);
        } catch (error) {
            return addCorsHeaders(new Response('Image not found', { status: 404 }), request);
        }
    }

    // Default route - HTML homepage with recent snapshots
    const snapshots = await getRecentSnapshots(snapshotsPath, youtubeSnapshotsDir);
    const tiles = snapshots.map(s =>
        `<div class="tile"><img src="${escapeHtml(s.jpgUrl)}" loading="lazy" alt="${escapeHtml(s.name)}" data-gif="${escapeHtml(s.gifUrl)}"></div>`
    ).join('');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Webcam Snapshot Service</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: monospace; background: #000; color: #fff; }
  .info { padding: 2rem; }
  .info h1 { margin-bottom: 1rem; }
  .info pre { white-space: pre-wrap; line-height: 1.6; opacity: 0.8; }
  .grid { display: flex; flex-wrap: wrap; }
  .tile { width: 25%; }
  .tile img { display: block; width: 100%; height: auto; }
  @media (max-width: 800px) { .tile { width: 50%; } }
</style>
</head>
<body>
<div class="info">
  <h1>Webcam Snapshot Service</h1>
  <pre>
Available endpoints:

1. Webcam Snapshots:
   /snapshot?url=YOUR_WEBCAM_URL&width=320
   /redirect?url=YOUR_WEBCAM_URL&format=jpg&width=320

   Examples:
   /snapshot?url=https://camsecure.co/HLS/swanagecamlifeboat.m3u8
   /snapshot?url=https://camsecure.co/HLS/leicesterair.m3u8
   /snapshot?url=https://camsecure.co/HLS/swanage.m3u8
   /snapshot?url=https://camsecure.co/HLS/salterns.m3u8

2. YouTube Snapshots:
   /youtube-snapshot?url=YOUR_YOUTUBE_URL
   /youtube-snapshot/redirect?url=YOUR_YOUTUBE_URL&format=jpg

   Examples:
   /youtube-snapshot?url=https://www.youtube.com/watch?v=u4UZ4UvZXrg
   /youtube-snapshot?url=https://www.youtube.com/watch?v=ydYDqZQpim8
  </pre>
</div>
${snapshots.length > 0 ? `<div class="grid">${tiles}</div>` : ''}
<script>
document.querySelectorAll('.tile').forEach(tile => {
  const img = tile.querySelector('img');
  const jpgSrc = img.src;
  const gifSrc = img.dataset.gif;
  tile.addEventListener('mouseenter', () => { img.src = gifSrc; });
  tile.addEventListener('mouseleave', () => { img.src = jpgSrc; });
});
</script>
</body>
</html>`;

    return addCorsHeaders(new Response(html, {
        headers: { 'Content-Type': 'text/html' }
    }), request);
}

// Only create directories, start the server and schedule cleanup when this
// file is the program being run, so that importing it (as the tests do) has
// no side effects.
if (import.meta.main) {
    // Ensure the YouTube snapshots directory exists and schedule its cleanup
    await initYouTubeSnapshots();

    // Ensure snapshots directory exists
    try {
        await Deno.mkdir(SNAPSHOTS_DIR, { recursive: true });
    } catch (error) {
        if (!(error instanceof Deno.errors.AlreadyExists)) {
            throw error;
        }
    }

    // Start the HTTP server
    Deno.serve({ port: PORT }, (request: Request) => handleWebcamRequest(request));

    // Run cleanup every hour
    setInterval(() => cleanupOldSnapshots(), 60 * 60 * 1000);

    console.log(`Server running on port ${PORT}`);
}
