import {
  assertEquals,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import {
  addCorsHeaders,
  buildJpegFfmpegArgs,
  cleanupOldSnapshots,
  corsHeaders,
  createImageResponse,
  getAllowedOrigin,
  getJpegWidth,
  handleWebcamRequest,
  jpegScaleFilter,
} from "./webcam-snapshot.ts";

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
    await Deno.writeFile(join(dir, "snapshot-pair.jpg"), new Uint8Array([1]));
    await Deno.writeFile(join(dir, "snapshot-pair.gif"), new Uint8Array([1]));
    await Deno.writeFile(join(dir, "snapshot-jpg-only.jpg"), new Uint8Array([1]));
    // An isolated YouTube directory too: the homepage lists the newest 24
    // pairs across both, so real local snapshots could crowd the fixture out.
    const youtubeDir = join(dir, "youtube");
    await Deno.mkdir(youtubeDir);
    await Deno.writeFile(join(youtubeDir, "youtube-abc-pair.jpg"), new Uint8Array([1]));
    await Deno.writeFile(join(youtubeDir, "youtube-abc-pair.gif"), new Uint8Array([1]));

    const res = await handleWebcamRequest(new Request(`${base}/`), dir, youtubeDir);
    assertEquals(res.status, 200);
    assertEquals(res.headers.get("Content-Type"), "text/html");
    const html = await res.text();
    assertStringIncludes(html, "<title>Webcam Snapshot Service</title>");
    assertStringIncludes(html, 'src="/images/snapshot-pair.jpg"');
    assertStringIncludes(html, 'data-gif="/images/snapshot-pair.gif"');
    assertStringIncludes(html, 'src="/youtube-snapshot/images/youtube-abc-pair.jpg"');
    assertEquals(html.includes("snapshot-jpg-only"), false);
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
