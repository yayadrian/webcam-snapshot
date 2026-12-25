import {
  assertEquals,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import {
  addCorsHeaders,
  buildCaptureFfmpegArgs,
  buildJpegFfmpegArgs,
  cleanupOldSnapshots,
  corsHeaders,
  createImageResponse,
  escapeHtml,
  getAllowedOrigin,
  getJpegWidth,
  handleWebcamRequest,
  jpegScaleFilter,
  runWithDeadline,
  validateWebcamUrl,
} from "./webcam-snapshot.ts";
import { dns, stopEgressProxy } from "./egress-proxy.ts";

// Replace DNS lookups so no test depends on the network
function stubDns(answers: Record<string, string[]>): () => void {
  const original = dns.resolve;
  dns.resolve = (hostname: string) => Promise.resolve(answers[hostname] ?? []);
  return () => { dns.resolve = original; };
}

// --- Unit tests for JPEG scaling ---

Deno.test("getJpegWidth preserves source resolution when omitted", () => {
  assertEquals(getJpegWidth(new URL("http://localhost/redirect")), undefined);
});

Deno.test("getJpegWidth accepts width and legacy aliases", () => {
  assertEquals(getJpegWidth(new URL("http://localhost/redirect?width=320")), 320);
  assertEquals(getJpegWidth(new URL("http://localhost/redirect?w=240")), 240);
  assertEquals(getJpegWidth(new URL("http://localhost/redirect?scale=160")), 160);
});

Deno.test("getJpegWidth rejects invalid or unsafe widths", () => {
  assertEquals(getJpegWidth(new URL("http://localhost/redirect?width=0")), null);
  assertEquals(getJpegWidth(new URL("http://localhost/redirect?width=320.5")), null);
  assertEquals(getJpegWidth(new URL("http://localhost/redirect?width=99999")), null);
});

Deno.test("jpegScaleFilter preserves aspect ratio with an even height", () => {
  assertEquals(jpegScaleFilter(320), "scale=320:-2");
});

Deno.test("buildJpegFfmpegArgs preserves source resolution when width is omitted", () => {
  assertEquals(buildJpegFfmpegArgs("input.ts", "output.jpg"), [
    "-loglevel",
    "info",
    "-i",
    "input.ts",
    "-vframes",
    "1",
    "-f",
    "image2",
    "-y",
    "output.jpg",
  ]);
});

Deno.test("buildJpegFfmpegArgs adds scale filter for an explicit width", () => {
  assertEquals(buildJpegFfmpegArgs("input.ts", "output.jpg", 320), [
    "-loglevel",
    "info",
    "-i",
    "input.ts",
    "-vf",
    "scale=320:-2",
    "-vframes",
    "1",
    "-f",
    "image2",
    "-y",
    "output.jpg",
  ]);
});

Deno.test("createImageResponse includes JPEG type and exact content length", async () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const response = createImageResponse(jpeg, "snapshot.jpg");

  assertEquals(response.status, 200);
  assertEquals(response.headers.get("Content-Type"), "image/jpeg");
  assertEquals(response.headers.get("Content-Length"), "4");
  assertEquals(new Uint8Array(await response.arrayBuffer()), jpeg);
});

Deno.test("createImageResponse preserves the GIF content type", () => {
  const response = createImageResponse(new Uint8Array([0x47]), "snapshot.gif");

  assertEquals(response.headers.get("Content-Type"), "image/gif");
  assertEquals(response.headers.get("Content-Length"), "1");
});

// --- Unit tests for getAllowedOrigin ---

function requestWithOrigin(origin: string | null): Request {
  const headers = new Headers();
  if (origin) headers.set("Origin", origin);
  return new Request("http://localhost:3000/", { headers });
}

Deno.test("getAllowedOrigin - allows yayproject.com", () => {
  const req = requestWithOrigin("https://yayproject.com");
  assertEquals(getAllowedOrigin(req), "https://yayproject.com");
});

Deno.test("getAllowedOrigin - allows subdomain of yayproject.com", () => {
  const req = requestWithOrigin("https://app.yayproject.com");
  assertEquals(getAllowedOrigin(req), "https://app.yayproject.com");
});

Deno.test("getAllowedOrigin - allows deep subdomain", () => {
  const req = requestWithOrigin("https://a.b.yayproject.com");
  assertEquals(getAllowedOrigin(req), "https://a.b.yayproject.com");
});

Deno.test("getAllowedOrigin - rejects other domains", () => {
  const req = requestWithOrigin("https://evil.com");
  assertEquals(getAllowedOrigin(req), null);
});

Deno.test("getAllowedOrigin - rejects null origin", () => {
  const req = requestWithOrigin(null);
  assertEquals(getAllowedOrigin(req), null);
});

Deno.test("getAllowedOrigin - rejects invalid origin", () => {
  const headers = new Headers();
  headers.set("Origin", "not-a-url");
  const req = new Request("http://localhost:3000/", { headers });
  assertEquals(getAllowedOrigin(req), null);
});

// --- Unit tests for corsHeaders ---

Deno.test("corsHeaders - returns CORS headers for allowed origin", () => {
  const req = requestWithOrigin("https://yayproject.com");
  const headers = corsHeaders(req);
  assertEquals(headers["Access-Control-Allow-Origin"], "https://yayproject.com");
  assertEquals(headers["Access-Control-Allow-Methods"], "GET, OPTIONS");
  assertEquals(headers["Access-Control-Allow-Headers"], "Content-Type");
  assertEquals(headers["Vary"], "Origin");
});

Deno.test("corsHeaders - returns empty object for disallowed origin", () => {
  const req = requestWithOrigin("https://evil.com");
  const headers = corsHeaders(req);
  assertEquals(Object.keys(headers).length, 0);
});

// --- Unit tests for addCorsHeaders ---

Deno.test("addCorsHeaders - adds headers to response for allowed origin", () => {
  const req = requestWithOrigin("https://yayproject.com");
  const original = new Response("ok", { status: 200 });
  const result = addCorsHeaders(original, req);
  assertEquals(
    result.headers.get("Access-Control-Allow-Origin"),
    "https://yayproject.com",
  );
  assertEquals(result.status, 200);
});

Deno.test("addCorsHeaders - returns original response for disallowed origin", () => {
  const req = requestWithOrigin("https://evil.com");
  const original = new Response("ok", { status: 200 });
  const result = addCorsHeaders(original, req);
  assertEquals(result.headers.get("Access-Control-Allow-Origin"), null);
});

// --- HTTP handler tests ---
//
// These call the real request handler directly: no server, no port. Only
// requests that are answered before a snapshot is taken are used, so nothing
// here reaches ffmpeg, yt-dlp or the network. Anything that touches the
// filesystem is pointed at a temporary directory that is removed afterwards.

const base = "http://localhost:3000";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "webcam-snapshot-test-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("handler - /snapshot and /redirect without url return 400", async () => {
  for (const path of ["/snapshot", "/redirect", "/snapshot?url=", "/redirect?format=gif"]) {
    const res = await handleWebcamRequest(new Request(`${base}${path}`));
    assertEquals(res.status, 400, path);
    assertEquals(await res.text(), "Missing url parameter", path);
  }
});

Deno.test("handler - /redirect with an invalid format returns 400", async () => {
  const res = await handleWebcamRequest(new Request(`${base}/redirect?url=x&format=png`));
  assertEquals(res.status, 400);
  assertEquals(await res.text(), "Format must be either jpg or gif");
});

Deno.test("handler - /snapshot and /redirect with an invalid width return 400", async () => {
  const paths = [
    "/snapshot?url=x&width=abc",
    "/snapshot?url=x&width=15",
    "/snapshot?url=x&w=1921",
    "/redirect?url=x&width=320.5",
    "/redirect?url=x&format=gif&scale=-1",
  ];
  for (const path of paths) {
    const res = await handleWebcamRequest(new Request(`${base}${path}`));
    assertEquals(res.status, 400, path);
    assertEquals(await res.text(), "Width must be an integer between 16 and 1920", path);
  }
});

// --- Webcam URL validation ---

Deno.test("validateWebcamUrl - accepts public http and https URLs", () => {
  const urls = [
    // The README, homepage and integration test examples
    "https://camsecure.co/HLS/swanagecamlifeboat.m3u8",
    "https://camsecure.co/HLS/leicesterair.m3u8",
    "https://camsecure.co/HLS/swanage.m3u8",
    "https://camsecure.co/HLS/salterns.m3u8",
    "http://example.com/stream.m3u8",
    "https://cdn.example.co.uk:8443/live/cam1/index.m3u8?token=a%20b&x=1",
    "http://8.8.8.8/stream.m3u8",
    "http://172.15.0.1/a",
    "http://172.32.0.1/a",
    "http://100.63.0.1/a",
    "http://192.169.0.1/a",
    "http://[2606:4700:4700::1111]/stream.m3u8",
    "https://localhost.example.com/a",
    "https://internal.example.com/a",
  ];
  for (const url of urls) {
    assertEquals(validateWebcamUrl(url), new URL(url).href, url);
  }
  // Upper-case scheme and host are normalised, not refused
  assertEquals(validateWebcamUrl("HTTPS://CamSecure.co/HLS/swanage.m3u8"), "https://camsecure.co/HLS/swanage.m3u8");
});

// Every value the webcam routes must refuse. Shared with the handler test below.
const rejectedWebcamUrls = [
  "http://user:pw@example.com/live.m3u8",
  "https://user@example.com/live.m3u8",
  // Not a URL, or not http(s)
  "x",
  "camsecure.co/HLS/swanage.m3u8",
  "/etc/passwd",
  "-i",
  "-f lavfi",
  "file:///etc/passwd",
  "file:/etc/passwd",
  "concat:/etc/passwd|/etc/hosts",
  "subfile,,start,0,end,100,,:/etc/passwd",
  "rtsp://example.com/stream",
  "rtmp://example.com/live",
  "ftp://example.com/a.ts",
  "gopher://example.com/",
  "tcp://example.com:80",
  "udp://239.0.0.1:1234",
  "unix:///var/run/docker.sock",
  "data:text/plain;base64,AAAA",
  "pipe:0",
  "http://",
  // localhost-style names
  "http://localhost/",
  "http://localhost:3000/snapshot",
  "http://LOCALHOST/",
  "http://localhost./",
  "http://foo.localhost/",
  "http://printer.local/",
  "http://host.docker.internal/",
  "http://metadata.google.internal/computeMetadata/v1/",
  "http://router.localdomain/",
  "http://nas.home.arpa/",
  "http://redis:6379/",
  "http://intranet/",
  // Loopback
  "http://127.0.0.1/",
  "http://127.0.0.1:1234/v.mp4",
  "http://127.1.2.3/",
  "http://2130706433/",
  "http://0x7f000001/",
  "http://0x7f.0.0.1/",
  "http://0177.0.0.1/",
  "http://127.1/",
  "http://0.0.0.0/",
  "http://0/",
  "http://[::1]/",
  "http://[::1]:8080/",
  "http://[::]/",
  "http://[0:0:0:0:0:0:0:1]/",
  "http://[::ffff:127.0.0.1]/",
  "http://[::ffff:7f00:1]/",
  "http://[::127.0.0.1]/",
  // Private ranges
  "http://10.0.0.1/",
  "http://10.255.255.255/",
  "http://172.16.0.1/",
  "http://172.31.255.255/",
  "http://192.168.1.1/",
  "http://100.64.0.1/",
  "http://198.18.0.1/",
  "http://[fc00::1]/",
  "http://[fd12:3456:789a::1]/",
  "http://[::ffff:10.0.0.1]/",
  "http://[::ffff:192.168.1.1]/",
  "http://[64:ff9b::10.0.0.1]/",
  "http://[2002:7f00:1::]/",
  // Link-local, including the cloud metadata address
  "http://169.254.169.254/latest/meta-data/",
  "http://169.254.0.1/",
  "http://[fe80::1]/",
  "http://[::ffff:169.254.169.254]/",
  // Multicast, reserved and broadcast
  "http://224.0.0.1/",
  "http://255.255.255.255/",
  "http://[ff02::1]/",
];

Deno.test("validateWebcamUrl - rejects non-http schemes and loopback, private, link-local and localhost-style hosts", () => {
  for (const url of rejectedWebcamUrls) {
    assertEquals(validateWebcamUrl(url), null, url);
  }
});

Deno.test("buildCaptureFfmpegArgs - restricts ffmpeg to plain HTTP: no file, TLS or proxy tunnel of its own", () => {
  const args = buildCaptureFfmpegArgs("https://camsecure.co/HLS/swanage.m3u8", "out.ts");
  const whitelist = args.indexOf("-protocol_whitelist");
  const input = args.indexOf("-i");
  assertEquals(whitelist >= 0 && whitelist < input, true, "whitelist must be an input option, before -i");
  assertEquals(args[whitelist + 1], "http,tcp,crypto");
  const formats = args.indexOf("-format_whitelist");
  assertEquals(formats >= 0 && formats < input, true, "format whitelist must be an input option, before -i");
  const allowedFormats = args[formats + 1].split(",");
  assertEquals(allowedFormats.includes("hls"), true);
  // Formats that are lists of other URLs to open must stay out
  for (const format of ["concat", "dash", "imf", "sdp", "rtsp", "image2", "lavfi", "tee"]) {
    assertEquals(allowedFormats.includes(format), false, format);
  }
  // https is handed to ffmpeg in the plain-http form the egress proxy undoes
  assertEquals(args[input + 1], "http://camsecure.co.p443.tls.invalid/HLS/swanage.m3u8");
  assertEquals(buildCaptureFfmpegArgs("http://example.com/a.m3u8", "out.ts").includes("http://example.com/a.m3u8"), true);
  assertEquals(args[args.length - 1], "out.ts");
});

// Replace Deno.Command with a recorder, so a test can assert that nothing
// would have been run
type RecordedCommand = { cmd: string; args: string[]; env?: Record<string, string>; clearEnv?: boolean };
function recordDenoCommand(): { calls: RecordedCommand[]; restore: () => void } {
  const calls: RecordedCommand[] = [];
  const OriginalCommand = Deno.Command;
  // deno-lint-ignore no-explicit-any
  (Deno as any).Command = class {
    constructor(cmd: string, opts?: Deno.CommandOptions) {
      calls.push({ cmd, args: [...(opts?.args ?? [])], env: opts?.env, clearEnv: opts?.clearEnv });
    }
    output(): Promise<Deno.CommandOutput> {
      return Promise.resolve({
        success: false,
        code: 1,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        signal: null,
      });
    }
    spawn() {
      return {
        status: Promise.resolve({ success: false, code: 1, signal: null }),
        stderr: new Response("").body,
        kill() {},
      };
    }
  };
  // deno-lint-ignore no-explicit-any
  return { calls, restore: () => { (Deno as any).Command = OriginalCommand; } };
}

// Silence the handler's expected error logging for a test that drives a failure
function muteConsole(): () => void {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  return () => { console.log = log; console.error = error; };
}

Deno.test("handler - /snapshot and /redirect refuse unsafe urls with 400 and never start ffmpeg", async () => {
  const commands = recordDenoCommand();
  try {
    await withTempDir(async (dir) => {
      for (const videoUrl of rejectedWebcamUrls) {
        for (const route of ["/snapshot", "/redirect"]) {
          const res = await handleWebcamRequest(
            new Request(`${base}${route}?url=${encodeURIComponent(videoUrl)}`),
            dir,
            join(dir, "youtube"),
          );
          assertEquals(res.status, 400, `${route} ${videoUrl}`);
          assertEquals(await res.text(), "url must be an http or https URL with a public host and no username or password", `${route} ${videoUrl}`);
        }
      }
      const entries: string[] = [];
      for await (const entry of Deno.readDir(dir)) entries.push(entry.name);
      assertEquals(entries, []);
    });
    assertEquals(commands.calls, []);
  } finally {
    commands.restore();
  }
});

Deno.test("handler - a valid url reaches ffmpeg normalised, with the protocol whitelist, behind the egress proxy", async () => {
  // Deno.Command is stubbed to fail, so the request ends in a 500 without
  // ffmpeg or the network being used.
  const commands = recordDenoCommand();
  const unmute = muteConsole();
  const restoreDns = stubDns({ "camsecure.co": ["93.184.216.34"] });
  try {
    await withTempDir(async (dir) => {
      const res = await handleWebcamRequest(
        new Request(`${base}/snapshot?url=${encodeURIComponent("HTTPS://CamSecure.co/HLS/swanage.m3u8")}`),
        dir,
      );
      assertEquals(res.status, 500);
      await res.body?.cancel();
      assertEquals(commands.calls.length, 1);
      const { cmd, args, env, clearEnv } = commands.calls[0];
      assertEquals(cmd, "ffmpeg");
      assertEquals(args[args.indexOf("-i") + 1], "http://camsecure.co.p443.tls.invalid/HLS/swanage.m3u8");
      assertEquals(args[args.indexOf("-protocol_whitelist") + 1], "http,tcp,crypto");
      assertEquals(/^http:\/\/127\.0\.0\.1:\d+$/.test(env?.http_proxy ?? ""), true, "ffmpeg must be given the egress proxy");
      assertEquals(clearEnv, true, "an inherited no_proxy must not reach ffmpeg");
      assertEquals(Object.keys(env ?? {}).sort(), ["PATH", "http_proxy"]);
    });
  } finally {
    restoreDns();
    unmute();
    commands.restore();
    await stopEgressProxy();
  }
});

Deno.test("handler - a public-looking name that resolves to an internal address is refused before ffmpeg starts", async () => {
  const commands = recordDenoCommand();
  const restoreDns = stubDns({
    "rebind.example.com": ["10.0.0.5"],
    "mixed.example.com": ["93.184.216.34", "127.0.0.1"],
    "v6.example.com": ["fd00::1"],
    // nxdomain.example.com has no answer
  });
  try {
    await withTempDir(async (dir) => {
      for (const host of ["rebind.example.com", "mixed.example.com", "v6.example.com", "nxdomain.example.com"]) {
        for (const route of ["/snapshot", "/redirect"]) {
          const res = await handleWebcamRequest(
            new Request(`${base}${route}?url=${encodeURIComponent(`https://${host}/live.m3u8`)}`),
            dir,
            join(dir, "youtube"),
          );
          assertEquals(res.status, 400, `${route} ${host}`);
          await res.body?.cancel();
        }
      }
    });
    assertEquals(commands.calls, []);
  } finally {
    restoreDns();
    commands.restore();
  }
});

Deno.test("runWithDeadline - kills a process that ignores SIGTERM, and returns the result of one that finishes", async () => {
  const run = (script: string, ms: number) =>
    runWithDeadline(new Deno.Command("sh", { args: ["-c", script], stdout: "null", stderr: "piped" }), ms);
  assertEquals(await run("echo oops >&2; exit 3", 10_000), { success: false, stderr: "oops\n" });
  assertEquals((await run("exit 0", 10_000)).success, true);
  const started = Date.now();
  assertEquals((await run("trap '' TERM; while :; do :; done", 200)).success, false);
  assertEquals(Date.now() - started < 5_000, true);
});

// --- Homepage escaping ---

Deno.test("escapeHtml - escapes the characters that can break out of text or an attribute", () => {
  assertEquals(
    escapeHtml(`"><img src=x onerror='alert(1)'>&amp;`),
    "&quot;&gt;&lt;img src=x onerror=&#39;alert(1)&#39;&gt;&amp;amp;",
  );
  assertEquals(escapeHtml("snapshot-2026-01-01T00-00-00-000Z"), "snapshot-2026-01-01T00-00-00-000Z");
});

Deno.test("handler - homepage does not render stored files with unexpected or hostile names", async () => {
  await withTempDir(async (dir) => {
    const youtubeDir = join(dir, "youtube");
    await Deno.mkdir(youtubeDir);
    const ts = "2026-01-01T00-00-00-000Z";
    const hostile = [
      [dir, `snapshot-"><img src=x onerror=alert(1)>`],
      [dir, `snapshot-${ts}" onerror="alert(1)`],
      [dir, `snapshot-${ts}.jpg.evil`],
      [dir, "snapshot-not-a-timestamp"],
      [youtubeDir, `youtube-"><img src=x onerror=alert(1)>-${ts}`],
      [youtubeDir, `youtube-<script>x-${ts}`],
      [youtubeDir, `youtube-abc" onload="x-${ts}`],
      [youtubeDir, `youtube-tooshort-${ts}`],
      [youtubeDir, `youtube-dQw4w9WgXcQ-${ts}" x="`],
    ];
    for (const [where, name] of hostile) {
      await Deno.writeFile(join(where, `${name}.jpg`), new Uint8Array([1]));
      await Deno.writeFile(join(where, `${name}.gif`), new Uint8Array([1]));
    }
    // One well-formed pair in each directory, which must still be listed
    for (const ext of ["jpg", "gif"]) {
      await Deno.writeFile(join(dir, `snapshot-${ts}.${ext}`), new Uint8Array([1]));
      await Deno.writeFile(join(youtubeDir, `youtube-dQw4w9WgXcQ-${ts}.${ext}`), new Uint8Array([1]));
    }

    const res = await handleWebcamRequest(new Request(`${base}/`), dir, youtubeDir);
    assertEquals(res.status, 200);
    const html = await res.text();

    assertEquals(html.match(/<div class="tile">/g)?.length, 2);
    assertStringIncludes(html, `src="/images/snapshot-${ts}.jpg"`);
    assertStringIncludes(html, `src="/youtube-snapshot/images/youtube-dQw4w9WgXcQ-${ts}.jpg"`);
    for (const marker of ["onerror", "onload", "<img src=x", "<script>x", "tooshort", "not-a-timestamp", ".evil", 'x="']) {
      assertEquals(html.includes(marker), false, marker);
    }
  });
});

Deno.test("handler - /images/ returns 404 for an unknown image", async () => {
  await withTempDir(async (dir) => {
    for (const path of ["/images/nonexistent.jpg", "/images/"]) {
      const res = await handleWebcamRequest(new Request(`${base}${path}`), dir);
      assertEquals(res.status, 404, path);
      assertEquals(await res.text(), "Image not found", path);
    }
  });
});

Deno.test("handler - /images/ serves JPG and GIF with the right Content-Type", async () => {
  await withTempDir(async (dir) => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const gif = new TextEncoder().encode("GIF89a");
    await Deno.writeFile(join(dir, "snapshot-test.jpg"), jpeg);
    await Deno.writeFile(join(dir, "snapshot-test.gif"), gif);

    const jpgRes = await handleWebcamRequest(new Request(`${base}/images/snapshot-test.jpg`), dir);
    assertEquals(jpgRes.status, 200);
    assertEquals(jpgRes.headers.get("Content-Type"), "image/jpeg");
    assertEquals(jpgRes.headers.get("Content-Length"), "4");
    assertEquals(new Uint8Array(await jpgRes.arrayBuffer()), jpeg);

    const gifRes = await handleWebcamRequest(new Request(`${base}/images/snapshot-test.gif`), dir);
    assertEquals(gifRes.status, 200);
    assertEquals(gifRes.headers.get("Content-Type"), "image/gif");
    assertEquals(new Uint8Array(await gifRes.arrayBuffer()), gif);
  });
});

Deno.test("handler - /images/ cannot be used to read files outside the snapshots directory", async () => {
  await withTempDir(async (parent) => {
    const dir = join(parent, "snapshots");
    await Deno.mkdir(dir);
    await Deno.writeTextFile(join(parent, "secret.txt"), "TOP-SECRET");

    const paths = [
      "/images/../secret.txt",
      "/images/%2e%2e/secret.txt",
      "/images/..%2Fsecret.txt",
      "/images/..%5Csecret.txt",
      "/images/..\\secret.txt",
      "/images//../../secret.txt",
      `/images/${join(parent, "secret.txt")}`,
      `/images/${encodeURIComponent(join(parent, "secret.txt"))}`,
    ];
    for (const path of paths) {
      const res = await handleWebcamRequest(new Request(`${base}${path}`), dir);
      const body = await res.text();
      assertEquals(body.includes("TOP-SECRET"), false, path);
    }
  });
});

Deno.test("handler - homepage returns 200 HTML listing recent snapshot pairs", async () => {
  await withTempDir(async (dir) => {
    // Fixtures use the names the service generates: anything else is not listed
    const pair = "snapshot-2026-01-01T00-00-00-000Z";
    const jpgOnly = "snapshot-2026-01-02T00-00-00-000Z";
    const youtubePair = "youtube-dQw4w9WgXcQ-2026-01-03T00-00-00-000Z";
    await Deno.writeFile(join(dir, `${pair}.jpg`), new Uint8Array([1]));
    await Deno.writeFile(join(dir, `${pair}.gif`), new Uint8Array([1]));
    await Deno.writeFile(join(dir, `${jpgOnly}.jpg`), new Uint8Array([1]));
    // An isolated YouTube directory too: the homepage lists the newest 24
    // pairs across both, so real local snapshots could crowd the fixture out.
    const youtubeDir = join(dir, "youtube");
    await Deno.mkdir(youtubeDir);
    await Deno.writeFile(join(youtubeDir, `${youtubePair}.jpg`), new Uint8Array([1]));
    await Deno.writeFile(join(youtubeDir, `${youtubePair}.gif`), new Uint8Array([1]));

    const res = await handleWebcamRequest(new Request(`${base}/`), dir, youtubeDir);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("Content-Type"), "text/html");
    const html = await res.text();
    assertStringIncludes(html, "<title>Webcam Snapshot Service</title>");
    assertStringIncludes(html, `src="/images/${pair}.jpg"`);
    assertStringIncludes(html, `data-gif="/images/${pair}.gif"`);
    assertStringIncludes(html, `alt="${pair}"`);
    assertStringIncludes(html, `src="/youtube-snapshot/images/${youtubePair}.jpg"`);
    assertEquals(html.includes(jpgOnly), false);
  });
});

Deno.test("handler - unknown paths fall through to the homepage", async () => {
  await withTempDir(async (dir) => {
    const res = await handleWebcamRequest(new Request(`${base}/no-such-route`), dir, join(dir, "youtube"));
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("Content-Type"), "text/html");
    await res.body?.cancel();
  });
});

Deno.test("handler - OPTIONS preflight returns 204 with CORS headers for an allowed origin", async () => {
  const res = await handleWebcamRequest(
    new Request(`${base}/snapshot`, {
      method: "OPTIONS",
      headers: { Origin: "https://app.yayproject.com" },
    }),
  );
  assertEquals(res.status, 204);
  assertEquals(res.headers.get("Access-Control-Allow-Origin"), "https://app.yayproject.com");
  assertEquals(res.headers.get("Access-Control-Allow-Methods"), "GET, OPTIONS");
  assertEquals(res.headers.get("Access-Control-Allow-Headers"), "Content-Type");
  assertEquals(res.headers.get("Vary"), "Origin");
});

Deno.test("handler - OPTIONS preflight returns 204 without CORS headers for other origins", async () => {
  for (const origin of ["https://evil.com", "https://notyayproject.com", null]) {
    const headers = new Headers();
    if (origin) headers.set("Origin", origin);
    const res = await handleWebcamRequest(
      new Request(`${base}/snapshot`, { method: "OPTIONS", headers }),
    );
    assertEquals(res.status, 204, String(origin));
    assertEquals(res.headers.get("Access-Control-Allow-Origin"), null, String(origin));
    assertEquals(res.headers.get("Access-Control-Allow-Methods"), null, String(origin));
  }
});

Deno.test("handler - responses carry CORS headers only for allowed origins", async () => {
  await withTempDir(async (dir) => {
    // One request per kind of response: error, image 404, homepage, YouTube route
    const paths = ["/snapshot", "/redirect?url=x&format=png", "/images/missing.jpg", "/", "/youtube-snapshot"];
    for (const path of paths) {
      const allowed = await handleWebcamRequest(
        new Request(`${base}${path}`, { headers: { Origin: "https://yayproject.com" } }),
        dir,
      );
      assertEquals(allowed.headers.get("Access-Control-Allow-Origin"), "https://yayproject.com", path);
      assertEquals(allowed.headers.get("Vary"), "Origin", path);
      await allowed.body?.cancel();

      const other = await handleWebcamRequest(
        new Request(`${base}${path}`, { headers: { Origin: "https://evil.com" } }),
        dir,
      );
      assertEquals(other.headers.get("Access-Control-Allow-Origin"), null, path);
      assertEquals(other.status, allowed.status, path);
      await other.body?.cancel();
    }
  });
});

Deno.test("handler - /youtube-snapshot routes are delegated to the YouTube handler", async () => {
  const missingUrl = await handleWebcamRequest(new Request(`${base}/youtube-snapshot`));
  assertEquals(missingUrl.status, 400);
  assertEquals(await missingUrl.text(), "Missing url parameter");

  const index = await handleWebcamRequest(new Request(`${base}/youtube-snapshot/`));
  assertEquals(index.status, 200);
  assertEquals(index.headers.get("Content-Type"), "text/plain");
  assertStringIncludes(await index.text(), "YouTube Snapshot Service");

  const unknown = await handleWebcamRequest(new Request(`${base}/youtube-snapshot/nope`));
  assertEquals(unknown.status, 404);
  assertEquals(await unknown.text(), "Not found");
});

// --- cleanupOldSnapshots, against a temporary directory only ---

Deno.test("cleanupOldSnapshots - keeps the newest 100 snapshot files and nothing else is touched", async () => {
  await withTempDir(async (dir) => {
    const names: string[] = [];
    for (let i = 0; i < 105; i++) {
      names.push(`snapshot-2026-01-01T00-00-00-${String(i).padStart(3, "0")}Z.jpg`);
    }
    for (const name of names) await Deno.writeFile(join(dir, name), new Uint8Array());
    await Deno.writeFile(join(dir, "temp-0000.ts"), new Uint8Array());
    await Deno.writeFile(join(dir, "aaa-unrelated.txt"), new Uint8Array());

    await cleanupOldSnapshots(dir);

    const remaining: string[] = [];
    for await (const entry of Deno.readDir(dir)) remaining.push(entry.name);
    remaining.sort();
    // The five oldest (lowest-sorting) snapshots are removed
    assertEquals(remaining, ["aaa-unrelated.txt", ...names.slice(5), "temp-0000.ts"].sort());
  });
});

Deno.test("cleanupOldSnapshots - leaves a directory with 100 or fewer snapshots alone", async () => {
  await withTempDir(async (dir) => {
    for (let i = 0; i < 100; i++) {
      await Deno.writeFile(join(dir, `snapshot-${String(i).padStart(3, "0")}.gif`), new Uint8Array());
    }
    await cleanupOldSnapshots(dir);
    let count = 0;
    for await (const _ of Deno.readDir(dir)) count++;
    assertEquals(count, 100);
  });
});
