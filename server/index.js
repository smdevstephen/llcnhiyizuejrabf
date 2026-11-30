import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import { runLookups } from "./lookup.js";
import { fetchGithubQuota, rateLimitErrorMessage } from "./github.js";
import { createSseResponder, noopProgress } from "./progress.js";
import { describeTarget, isSocialTarget, parseLookupList } from "./social.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, ".env") });

const app = express();
const PORT = Number(process.env.PORT) || 3001;
const token = process.env.GITHUB_TOKEN;

app.use(cors());
app.use(express.json());

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, githubTokenConfigured: Boolean(process.env.GITHUB_TOKEN) });
});

app.get("/api/quota", async (_req, res) => {
  try {
    const quota = await fetchGithubQuota(process.env.GITHUB_TOKEN);
    res.status(quota.error ? (quota.status ?? 502) : 200).json(quota);
  } catch (err) {
    res.status(502).json({ error: err.message ?? "Could not read GitHub rate limit" });
  }
});

async function blockedByRateLimit() {
  try {
    const quota = await fetchGithubQuota(process.env.GITHUB_TOKEN);
    if (quota?.remaining !== 0) return null;
    return {
      error: rateLimitErrorMessage(quota),
      status: 403,
      rateLimit: quota,
    };
  } catch {
    return null;
  }
}

function readUrlInput(body) {
  if (Array.isArray(body?.urls) && body.urls.length) {
    return body.urls;
  }
  if (typeof body?.url === "string" && body.url.trim()) {
    return body.url;
  }
  return null;
}

async function handleLookup(input, res, stream = false) {
  const { parsed, parseErrors } = parseLookupList(input);

  if (!parsed.length) {
    const msg =
      parseErrors[0]?.error ??
      "No valid URLs. Use a GitHub repo or profile, an X/Twitter profile, or a Facebook profile.";
    if (stream) {
      return { error: msg, status: 400 };
    }
    res.status(400).json({ error: msg, parseErrors });
    return null;
  }

  const { result } = await runLookups(parsed, token, stream ? res.emit : noopProgress);

  if (result.error) {
    const payload = {
      error: result.error,
      status: result.status ?? 502,
      rateLimit: result.rateLimit ?? null,
      parseErrors,
    };
    if (stream) return payload;
    res.status(payload.status).json(payload);
    return null;
  }

  const payload = {
    ...result,
    parseErrors: parseErrors.length ? parseErrors : null,
    parsedUrls: parsed.map((p) => describeTarget(p)),
  };

  if (stream) return { result: payload };
  res.json(payload);
  return null;
}

app.post("/api/lookup", async (req, res) => {
  const input = readUrlInput(req.body);
  if (!input) {
    return res.status(400).json({ error: "Missing url or urls in request body" });
  }
  const { parsed } = parseLookupList(input);
  if (parsed.some((item) => !isSocialTarget(item))) {
    const blocked = await blockedByRateLimit();
    if (blocked) {
      return res.status(blocked.status).json(blocked);
    }
  }
  await handleLookup(input, res, false);
});

app.post("/api/lookup/stream", async (req, res) => {
  const input = readUrlInput(req.body);
  if (!input) {
    return res.status(400).json({ error: "Missing url or urls in request body" });
  }

  const { parsed, parseErrors } = parseLookupList(input);
  if (!parsed.length) {
    return res.status(400).json({
      error:
        parseErrors[0]?.error ??
        "No valid URLs. Use a GitHub repo or profile, an X/Twitter profile, or a Facebook profile.",
      parseErrors,
    });
  }

  const blocked = parsed.some((item) => !isSocialTarget(item))
    ? await blockedByRateLimit()
    : null;
  const emit = createSseResponder(res);
  if (blocked) {
    emit({ event: "error", ...blocked });
    res.end();
    return;
  }
  const keepAlive = setInterval(() => {
    res.write(": keep-alive\n\n");
  }, 15000);

  try {
    const { result } = await runLookups(parsed, token, emit);

    if (result.error) {
      emit({
        event: "error",
        error: result.error,
        status: result.status ?? 502,
        rateLimit: result.rateLimit ?? null,
      });
      res.end();
      return;
    }

    emit({
      event: "done",
      result: {
        ...result,
        parseErrors: parseErrors.length ? parseErrors : null,
        parsedUrls: parsed.map((p) => describeTarget(p)),
      },
    });
    res.end();
  } catch (err) {
    emit({ event: "error", error: err.message ?? "Lookup failed" });
    res.end();
  } finally {
    clearInterval(keepAlive);
  }
});

const clientDist = join(__dirname, "..", "client", "dist");
if (existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get(/^(?!\/api(?:\/|$)).*/, (_req, res) => {
    res.sendFile(join(clientDist, "index.html"));
  });
}

function logReady(host) {
  console.log(`READY port=${PORT} host=${host}`);
}

const ipv4 = createServer(app);
ipv4.listen(PORT, "0.0.0.0", () => {
  logReady("0.0.0.0");
  console.log(
    existsSync(clientDist)
      ? `Serving UI from ${clientDist}`
      : "client/dist not found — API only. Build the client before production start."
  );
  console.log(
    process.env.GITHUB_TOKEN
      ? "GITHUB_TOKEN loaded"
      : "GITHUB_TOKEN not set — add server/.env or lookups may hit rate limits"
  );
});
ipv4.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. Stop the other process or change PORT in server/.env.`
    );
    process.exit(1);
  }
  throw err;
});

const ipv6 = createServer(app);
ipv6.listen({ port: PORT, host: "::", ipv6Only: true }, () => logReady("::"));
ipv6.on("error", (err) => {
  if (err.code === "EAFNOSUPPORT" || err.code === "EINVAL" || err.code === "EADDRINUSE") {
    console.log(`IPv6 listen skipped (${err.code})`);
    return;
  }
  throw err;
});