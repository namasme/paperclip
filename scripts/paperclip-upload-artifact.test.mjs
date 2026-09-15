import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "node:http";

const SCRIPT = new URL(
  "../skills/paperclip/scripts/paperclip-upload-artifact.sh",
  import.meta.url,
).pathname;

const COMPANY_ID = "company-1";
const ISSUE_ID = "issue-1";
const ATTACHMENT_ID = "att-1";

function makeTempArtifact() {
  const dir = mkdtempSync(join(tmpdir(), "paperclip-artifact-test-"));
  const file = join(dir, "walkthrough.txt");
  writeFileSync(file, "artifact body\n");
  return { dir, file };
}

function runScript(args, env) {
  return new Promise((resolve) => {
    execFile(
      "bash",
      [SCRIPT, ...args],
      { env: { ...process.env, ...env } },
      (error, stdout, stderr) => {
        resolve({ error, stdout, stderr });
      },
    );
  });
}

/**
 * Minimal Paperclip API stub for the upload helper:
 * - POST /companies/:cid/issues/:iid/attachments  -> attachment metadata
 * - GET  /issues/:iid                             -> issue identifier (configurable)
 * - POST /issues/:iid/work-products               -> work product
 */
function startStubServer({ issueResponse }) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const json = (payload, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (
        req.method === "POST" &&
        url.pathname === `/api/companies/${COMPANY_ID}/issues/${ISSUE_ID}/attachments`
      ) {
        assert.match(req.headers.authorization ?? "", /^Bearer /);
        json({
          id: ATTACHMENT_ID,
          byteSize: body.length,
          originalFilename: "walkthrough.txt",
          contentPath: `/api/attachments/${ATTACHMENT_ID}/content`,
          openPath: `/api/attachments/${ATTACHMENT_ID}/content`,
          downloadPath: `/api/attachments/${ATTACHMENT_ID}/content?download=1`,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === `/api/issues/${ISSUE_ID}`) {
        issueResponse(res, json);
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname === `/api/issues/${ISSUE_ID}/work-products`
      ) {
        const payload = JSON.parse(body);
        assert.equal(payload.type, "artifact");
        assert.equal(payload.metadata.attachmentId, ATTACHMENT_ID);
        json({ id: "wp-1" });
        return;
      }

      json({ error: "not found", url: req.url }, 404);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function envFor(port) {
  return {
    PAPERCLIP_API_URL: `http://127.0.0.1:${port}`,
    PAPERCLIP_API_KEY: "test-key",
    PAPERCLIP_RUN_ID: "run-test",
    PAPERCLIP_COMPANY_ID: COMPANY_ID,
    PAPERCLIP_TASK_ID: ISSUE_ID,
  };
}

test("--dry-run prints the deep-link pattern alongside resolved settings", async () => {
  const { dir, file } = makeTempArtifact();
  try {
    const result = await runScript(
      [file, "--title", "Walkthrough", "--dry-run"],
      envFor(1),
    );
    assert.equal(result.error, null, result.stderr);
    const settings = JSON.parse(result.stdout);
    assert.equal(settings.title, "Walkthrough");
    assert.equal(
      settings.deepLinkPathPattern,
      "/<company-prefix>/issues/<issue-identifier>#attachment-<attachment-id>",
    );
    assert.match(
      settings.deepLinkResolution,
      /GET \/api\/issues\/\{issueId\}/,
    );
    assert.match(settings.deepLinkResolution, /falls back to the content path/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live upload emits the in-app deep link in the final comment snippet", async () => {
  const server = await startStubServer({
    issueResponse: (_res, json) =>
      json({ id: ISSUE_ID, identifier: "STU-53" }),
  });
  const { dir, file } = makeTempArtifact();
  try {
    const result = await runScript(
      [file, "--title", "Walkthrough"],
      envFor(server.address().port),
    );
    assert.equal(result.error, null, result.stderr);

    const snippetAt = result.stdout.indexOf("Final comment snippet:");
    assert.notEqual(snippetAt, -1, "snippet section missing");
    const snippet = result.stdout.slice(snippetAt);
    assert.match(
      snippet,
      new RegExp(
        `^- Artifact: \\[Walkthrough\\]\\(/STU/issues/STU-53#attachment-${ATTACHMENT_ID}\\)$`,
        "m",
      ),
    );
    assert.match(
      snippet,
      /^- Raw file \(opens\/downloads the file itself\): \[Walkthrough\]\(\/api\/attachments\/att-1\/content\)$/m,
    );
    assert.ok(!/\[Walkthrough\]\(\/api\/attachments\/att-1\/content\)\n- Raw file/.test(snippet));

    const info = result.stdout.slice(0, snippetAt);
    assert.match(
      info,
      new RegExp(`^- Deep link: \\[Walkthrough\\]\\(/STU/issues/STU-53#attachment-${ATTACHMENT_ID}\\)$`, "m"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    server.close();
  }
});

test("falls back to the content-path-only snippet when the identifier lookup fails", async () => {
  const server = await startStubServer({
    issueResponse: (_res, json) => json({ error: "boom" }, 500),
  });
  const { dir, file } = makeTempArtifact();
  try {
    const result = await runScript(
      [file, "--title", "Walkthrough"],
      envFor(server.address().port),
    );
    assert.equal(result.error, null, result.stderr);

    const snippetAt = result.stdout.indexOf("Final comment snippet:");
    assert.notEqual(snippetAt, -1, "snippet section missing");
    const snippet = result.stdout.slice(snippetAt);
    assert.match(
      snippet,
      /^- Artifact: \[Walkthrough\]\(\/api\/attachments\/att-1\/content\)$/m,
    );
    assert.ok(!snippet.includes("#attachment-"), "no deep link expected on fallback");
    assert.ok(!result.stdout.includes("Deep link:"), "no deep-link info line expected on fallback");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    server.close();
  }
});

test("--output json includes the resolved deepLink and null on fallback", async () => {
  const goodServer = await startStubServer({
    issueResponse: (_res, json) =>
      json({ id: ISSUE_ID, identifier: "STU-53" }),
  });
  const badServer = await startStubServer({
    issueResponse: (_res, json) => json({ error: "boom" }, 500),
  });
  const { dir, file } = makeTempArtifact();
  try {
    const good = await runScript(
      [file, "--title", "Walkthrough", "--output", "json"],
      envFor(goodServer.address().port),
    );
    assert.equal(good.error, null, good.stderr);
    const goodPayload = JSON.parse(good.stdout);
    assert.equal(
      goodPayload.deepLink,
      `/STU/issues/STU-53#attachment-${ATTACHMENT_ID}`,
    );

    const bad = await runScript(
      [file, "--title", "Walkthrough", "--output", "json"],
      envFor(badServer.address().port),
    );
    assert.equal(bad.error, null, bad.stderr);
    const badPayload = JSON.parse(bad.stdout);
    assert.equal(badPayload.deepLink, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    goodServer.close();
    badServer.close();
  }
});
