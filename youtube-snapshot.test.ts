import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  cleanupOldSnapshots,
  extractYouTubeVideoId,
  getYouTubeThumbnail,
  handleYouTubeSnapshot,
} from "./youtube-snapshot.ts";

// Run a test against a temporary snapshots directory that is removed afterwards
async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "youtube-snapshot-test-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("extractYouTubeVideoId - watch URL", () => {
  assertEquals(
    extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "dQw4w9WgXcQ",
  );
});

Deno.test("extractYouTubeVideoId - watch URL with extra params", () => {
  assertEquals(
    extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42"),
    "dQw4w9WgXcQ",
  );
});

Deno.test("extractYouTubeVideoId - short URL", () => {
  assertEquals(
    extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ"),
    "dQw4w9WgXcQ",
  );
});

Deno.test("extractYouTubeVideoId - embed URL", () => {
  assertEquals(
    extractYouTubeVideoId("https://www.youtube.com/embed/dQw4w9WgXcQ"),
    "dQw4w9WgXcQ",
  );
});

Deno.test("extractYouTubeVideoId - invalid URL returns null", () => {
  assertEquals(extractYouTubeVideoId("https://example.com"), null);
});

Deno.test("extractYouTubeVideoId - empty string returns null", () => {
  assertEquals(extractYouTubeVideoId(""), null);
});

Deno.test("extractYouTubeVideoId - random text returns null", () => {
  assertEquals(extractYouTubeVideoId("not a url at all"), null);
});

// Thumbnail fallback tests using fetch and Deno.Command stubs

function stubFetch(responses: Map<string, { ok: boolean; status: number; body: Uint8Array }>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const stub = responses.get(url);
    if (stub) {
      return Promise.resolve(new Response(stub.body as unknown as BodyInit, { status: stub.status }));
    }
    return Promise.resolve(new Response("Not found", { status: 404 }));
  };
  return () => { globalThis.fetch = originalFetch; };
}

// Stub Deno.Command so tests don't require ffmpeg to be installed
function stubDenoCommand() {
  const OriginalCommand = Deno.Command;
  // deno-lint-ignore no-explicit-any
  (Deno as any).Command = class {
    constructor(_cmd: string, _opts?: Deno.CommandOptions) {}
    output(): Promise<Deno.CommandOutput> {
      return Promise.resolve({
        success: true,
        code: 0,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        signal: null,
      });
    }
  };
  // deno-lint-ignore no-explicit-any
  return () => { (Deno as any).Command = OriginalCommand; };
}

Deno.test("getYouTubeThumbnail - skips placeholder-sized live/maxres, uses hqdefault", async () => {
  const smallPlaceholder = new Uint8Array(1000); // <5KB placeholder
  const validImage = new Uint8Array(10000);      // >5KB real image
  crypto.getRandomValues(validImage);

  const responses = new Map([
    ["https://img.youtube.com/vi/testid123/live.jpg", { ok: true, status: 200, body: smallPlaceholder }],
    ["https://img.youtube.com/vi/testid123/maxresdefault.jpg", { ok: true, status: 200, body: smallPlaceholder }],
    ["https://img.youtube.com/vi/testid123/hqdefault.jpg", { ok: true, status: 200, body: validImage }],
  ]);

  const restoreFetch = stubFetch(responses);
  const restoreCommand = stubDenoCommand();
  try {
    await withTempDir(async (dir) => {
      const result = await getYouTubeThumbnail("testid123", "test-timestamp", dir);
      assertEquals(result.jpgFilename, "youtube-testid123-test-timestamp.jpg");
      assertEquals(result.gifFilename, "youtube-testid123-test-timestamp.gif");
      assertEquals(await Deno.readFile(join(dir, result.jpgFilename)), validImage);
    });
  } finally {
    restoreFetch();
    restoreCommand();
  }
});

Deno.test("getYouTubeThumbnail - accepts small hqdefault without size check", async () => {
  const smallButValid = new Uint8Array(2000); // <5KB but hqdefault should still be accepted
  crypto.getRandomValues(smallButValid);

  const responses = new Map([
    ["https://img.youtube.com/vi/smallid/live.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
    ["https://img.youtube.com/vi/smallid/maxresdefault.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
    ["https://img.youtube.com/vi/smallid/hqdefault.jpg", { ok: true, status: 200, body: smallButValid }],
  ]);

  const restoreFetch = stubFetch(responses);
  const restoreCommand = stubDenoCommand();
  try {
    await withTempDir(async (dir) => {
      const result = await getYouTubeThumbnail("smallid", "test-ts", dir);
      assertEquals(result.jpgFilename, "youtube-smallid-test-ts.jpg");
      assertEquals(await Deno.readFile(join(dir, result.jpgFilename)), smallButValid);
    });
  } finally {
    restoreFetch();
    restoreCommand();
  }
});

Deno.test("getYouTubeThumbnail - throws when all thumbnails fail", async () => {
  const responses = new Map([
    ["https://img.youtube.com/vi/failid/live.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
    ["https://img.youtube.com/vi/failid/maxresdefault.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
    ["https://img.youtube.com/vi/failid/hqdefault.jpg", { ok: false, status: 404, body: new Uint8Array(0) }],
  ]);

  const restore = stubFetch(responses);
  try {
    await assertRejects(
      () => getYouTubeThumbnail("failid", "test-ts", "unused-because-nothing-is-written"),
      Error,
      "Failed to download any valid thumbnail",
    );
  } finally {
    restore();
  }
});

// --- handleYouTubeSnapshot ---
//
// Only requests that are answered before a snapshot is taken are used, so
// nothing here reaches yt-dlp, ffmpeg or the network.

const base = "http://localhost:3000";

Deno.test("handleYouTubeSnapshot - missing url returns 400", async () => {
  const paths = [
    "/youtube-snapshot",
    "/youtube-snapshot?url=",
    "/youtube-snapshot/redirect",
    "/youtube-snapshot/redirect?format=gif",
  ];
  for (const path of paths) {
    const res = await handleYouTubeSnapshot(new Request(`${base}${path}`));
    assertEquals(res.status, 400, path);
    assertEquals(await res.text(), "Missing url parameter", path);
  }
});

Deno.test("handleYouTubeSnapshot - redirect with an invalid format returns 400", async () => {
  const res = await handleYouTubeSnapshot(
    new Request(`${base}/youtube-snapshot/redirect?url=https://youtu.be/dQw4w9WgXcQ&format=png`),
  );
  assertEquals(res.status, 400);
  assertEquals(await res.text(), "Format must be either jpg or gif");
});

Deno.test("handleYouTubeSnapshot - unknown image returns 404", async () => {
  await withTempDir(async (dir) => {
    for (const path of ["/youtube-snapshot/images/nonexistent.jpg", "/youtube-snapshot/images/"]) {
      const res = await handleYouTubeSnapshot(new Request(`${base}${path}`), dir);
      assertEquals(res.status, 404, path);
      assertEquals(await res.text(), "Image not found", path);
    }
  });
});

Deno.test("handleYouTubeSnapshot - serves JPG and GIF with the right Content-Type", async () => {
  await withTempDir(async (dir) => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const gif = new TextEncoder().encode("GIF89a");
    await Deno.writeFile(join(dir, "youtube-test.jpg"), jpeg);
    await Deno.writeFile(join(dir, "youtube-test.gif"), gif);

    const jpgRes = await handleYouTubeSnapshot(new Request(`${base}/youtube-snapshot/images/youtube-test.jpg`), dir);
    assertEquals(jpgRes.status, 200);
    assertEquals(jpgRes.headers.get("Content-Type"), "image/jpeg");
    assertEquals(new Uint8Array(await jpgRes.arrayBuffer()), jpeg);

    const gifRes = await handleYouTubeSnapshot(new Request(`${base}/youtube-snapshot/images/youtube-test.gif`), dir);
    assertEquals(gifRes.status, 200);
    assertEquals(gifRes.headers.get("Content-Type"), "image/gif");
    assertEquals(new Uint8Array(await gifRes.arrayBuffer()), gif);
  });
});

Deno.test("handleYouTubeSnapshot - images route cannot read files outside the snapshots directory", async () => {
  await withTempDir(async (parent) => {
    const dir = join(parent, "youtube-snapshots");
    await Deno.mkdir(dir);
    await Deno.writeTextFile(join(parent, "secret.txt"), "TOP-SECRET");

    const paths = [
      "/youtube-snapshot/images/../secret.txt",
      "/youtube-snapshot/images/%2e%2e/secret.txt",
      "/youtube-snapshot/images/..%2Fsecret.txt",
      "/youtube-snapshot/images/..%5Csecret.txt",
      "/youtube-snapshot/images/..\\secret.txt",
      "/youtube-snapshot/images//../../secret.txt",
      `/youtube-snapshot/images/${join(parent, "secret.txt")}`,
      `/youtube-snapshot/images/${encodeURIComponent(join(parent, "secret.txt"))}`,
    ];
    for (const path of paths) {
      const res = await handleYouTubeSnapshot(new Request(`${base}${path}`), dir);
      const body = await res.text();
      assertEquals(body.includes("TOP-SECRET"), false, path);
    }
  });
});

Deno.test("handleYouTubeSnapshot - /youtube-snapshot/ returns the plain-text index", async () => {
  const res = await handleYouTubeSnapshot(new Request(`${base}/youtube-snapshot/`));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Content-Type"), "text/plain");
  assertStringIncludes(await res.text(), "YouTube Snapshot Service");
});

Deno.test("handleYouTubeSnapshot - unknown sub-path returns 404", async () => {
  for (const path of ["/youtube-snapshot/nope", "/youtube-snapshot/redirect/extra", "/youtube-snapshots"]) {
    const res = await handleYouTubeSnapshot(new Request(`${base}${path}`));
    assertEquals(res.status, 404, path);
    assertEquals(await res.text(), "Not found", path);
  }
});

// --- cleanupOldSnapshots, against a temporary directory only ---

Deno.test("cleanupOldSnapshots - keeps the newest 100 youtube files and nothing else is touched", async () => {
  await withTempDir(async (dir) => {
    const names: string[] = [];
    for (let i = 0; i < 105; i++) {
      names.push(`youtube-vid-2026-01-01T00-00-00-${String(i).padStart(3, "0")}Z.jpg`);
    }
    for (const name of names) await Deno.writeFile(join(dir, name), new Uint8Array());
    await Deno.writeFile(join(dir, "temp_segment-0000.mp4"), new Uint8Array());
    await Deno.writeFile(join(dir, "aaa-unrelated.txt"), new Uint8Array());

    await cleanupOldSnapshots(dir);

    const remaining: string[] = [];
    for await (const entry of Deno.readDir(dir)) remaining.push(entry.name);
    remaining.sort();
    // The five oldest (lowest-sorting) snapshots are removed
    assertEquals(remaining, ["aaa-unrelated.txt", "temp_segment-0000.mp4", ...names.slice(5)].sort());
  });
});
