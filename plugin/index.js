import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  createReplyAudienceTracker,
  stripAnswerHeader,
} from "./reply-audience.mjs";
import {
  DEFAULT_LINES, NO_LINES, createTopicHeaderStore,
  parseHeaderAction, topicForCommand, topicForReply,
} from "./topic-header-settings.mjs";

const CACHE_FILE = path.join(
  os.homedir(),
  ".openclaw",
  "workspace",
  "codex-usage-current.json",
);

const HEADER_TOPICS_FILE = path.join(os.homedir(), ".openclaw", "telegram-response-header-topics.json");
const RENDERER = path.join(os.homedir(), ".openclaw", "workspace", "tools", "render-limits-png");
const ANALYTICS_RENDERER = path.join(os.homedir(), ".openclaw", "workspace", "tools", "render-limits-analytics");
const IMAGE_DIR = path.join(os.homedir(), ".openclaw", "workspace", ".telegram-response-header-media");
const runFile = promisify(execFile);

const CACHE_MAX_AGE_MS = 10 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const RUN_RETENTION_MS = 30 * 60 * 1000;

const prefixedRuns = new Map();
const modelByRun = new Map();
// Per-session model observations. Never store prompts or response text.
const modelBySession = new Map();
const thinkingByRun = new Map();
const preparedThinking = new Map();

function cleanupMaps(now = Date.now()) {
  for (const [key, ts] of prefixedRuns) {
    if (now - ts > RUN_RETENTION_MS) {
      prefixedRuns.delete(key);
    }
  }

  for (const [key, value] of modelByRun) {
    if (now - value.ts > RUN_RETENTION_MS) {
      modelByRun.delete(key);
    }
  }
  for (const [key, value] of modelBySession) {
    if (now - value.ts > RUN_RETENTION_MS) modelBySession.delete(key);
  }
  for (const [key, value] of thinkingByRun) {
    if (now - value.ts > RUN_RETENTION_MS) thinkingByRun.delete(key);
  }
  for (const [key, value] of preparedThinking) {
    if (now - value.ts > 5000) preparedThinking.delete(key);
  }
}

function configuredTimeZone(api) {
  for (const zone of [api?.pluginConfig?.timeZone, process.env.OPENCLAW_USAGE_TIMEZONE, Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC"]) {
    if (typeof zone !== "string" || !zone.trim()) continue;
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone.trim() });
      return zone.trim();
    } catch {
      // An invalid zone must not prevent replies or reports.
    }
  }
  return "UTC";
}

function formatLocalTime(date = new Date(), api) {
  const zone = configuredTimeZone(api);
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, day: "2-digit", month: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC", day: "2-digit", month: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date);
  }
  const fields = Object.fromEntries(
    parts.filter((p) => p.type !== "literal").map((p) => [p.type, p.value])
  );
  return `${fields.day}.${fields.month} ${fields.hour}:${fields.minute}`;
}

function normalizeThinking(value) {
  if (typeof value !== "string") return "?";
  const levels = {off:"Off", minimal:"Minimal", low:"Low", medium:"Medium",
    high:"High", xhigh:"XHigh", max:"Max", ultra:"Ultra", adaptive:"Adaptive"};
  const key = value.trim().toLowerCase();
  return Object.hasOwn(levels,key) ? levels[key] : "?";
}

function observationIdentity(event, ctx) {
  const a = event?.sessionKey, b = ctx?.sessionKey;
  const x = event?.runId, y = ctx?.runId;
  if ((a && b && a !== b) || (x && y && x !== y)) return null;
  return { sessionKey: a ?? b, runId: x ?? y };
}

function observedRef(event) {
  if (typeof event?.resolvedRef === "string" && event.resolvedRef) return event.resolvedRef;
  return typeof event?.provider === "string" && event.provider &&
    typeof event?.model === "string" && event.model
    ? event.provider + "/" + event.model : null;
}

// Record only host-observed model metadata, never a requested configuration
// alias or the contents of a model request/response.
function rememberModel(event, ctx, phase) {
  const ids = observationIdentity(event, ctx);
  const ref = observedRef(event);
  if (!ids || !ids.runId || !ref) return;
  const prior = modelByRun.get(ids.runId);
  if (prior?.sessionKey && ids.sessionKey && prior.sessionKey !== ids.sessionKey) return;
  if (phase === "ended" && prior?.callId && event.callId && prior.callId !== event.callId) return;
  const sessionKey = ids.sessionKey ?? prior?.sessionKey;
  if (phase === "error") {
    if (prior?.callId && event.callId && prior.callId !== event.callId) return;
    if (prior?.ref === ref) {
      modelByRun.delete(ids.runId);
      thinkingByRun.delete(ids.runId);
      if (modelBySession.get(sessionKey)?.runId === ids.runId) modelBySession.delete(sessionKey);
    }
    return;
  }
  // An asynchronous end observation must not replace a more precise output
  // reference for the same attempt.
  if (phase === "ended" && prior?.phase === "output" && prior.ref !== ref) return;
  const record = { ref, runId: ids.runId, sessionKey, phase,
    callId: event.callId ?? (phase === "input" || phase === "started" ? undefined : prior?.callId),
    ts: Date.now() };
  modelByRun.set(ids.runId, record);
  if (sessionKey) {
    const current = modelBySession.get(sessionKey);
    // A delayed completion from a different run cannot overwrite the most
    // recently started run in a shared session.
    if (!current || current.runId === ids.runId || phase === "input" || phase === "started") {
      modelBySession.set(sessionKey, record);
    }
  }
}

function recentObservation(record, maxAge) {
  return record && Date.now() - record.ts >= 0 && Date.now() - record.ts <= maxAge;
}

function rememberThinking(event) {
  if (!event.runId) return;
  const ref = observedRef(event);
  if (!ref) return;
  const level = normalizeThinking(event.reasoningEffort);
  const old = thinkingByRun.get(event.runId);
  // A later hook without effort metadata cannot erase a known effort for
  // the same observed model/attempt. Starting a new call clears the entry.
  if (level === "?" && old?.ref === ref && recentObservation(old,RUN_RETENTION_MS)) return;
  thinkingByRun.set(event.runId,{ref,level,ts:Date.now()});
}

function thinkingForReply(event, runId, model) {
  const direct = normalizeThinking(event.usageState?.reasoningEffort);
  if (direct !== "?") return direct;
  const saved = runId && thinkingByRun.get(runId);
  return saved && saved.ref === model && Date.now()-saved.ts >= 0 &&
    Date.now()-saved.ts <= RUN_RETENTION_MS ? saved.level : "?";
}

function modelLineWithVersion(model, timestamp = true, api, level = "?") {
  const name = String(model).replace(/^openai\//u,"");
  const display = name.startsWith("gpt-") ? "gpt**\u200b" + name.slice(3) + "**" : "**" + name + "**";
  return "M:" + display + "-" + level + "." +
    (timestamp && quotaMatchesModel(model) ? " **Upd** " + formatLocalTime(new Date(),api) : "");
}

// Retain only the generated model line and routing metadata, never reply bodies.
// An exact session, short lifetime, bounded reuse and run conflict check prevent
// carrying an effort from a previous or concurrent turn.
function preparedKey(event,ctx,text) {
  const ids = observationIdentity(event,ctx);
  if (!ids) return null;
  const session = correlatedSession(event,ctx,ids);
  if (!session) return null;
  const raw = String(text ?? "");
  const body = stripAnswerHeader(raw);
  if (raw === body) return null;
  const line = raw.trimStart().split(/\r?\n/u).find(l=>l.startsWith("M:"));
  if (!line) return null;
  const canonical = line.replace(/\*\*/gu,"").replace(/\u200b/gu,"").replace(/[ \t]+/gu," ").trim();
  if (!/^M:\S+-(?:Off|Minimal|Low|Medium|High|XHigh|Max|Ultra|Adaptive|\?)\.(?: Upd \d{2}\.\d{2} \d{2}:\d{2})?$/u.test(canonical)) return null;
  return session + "\u0000" + canonical;
}

function rememberPrepared(event,ctx,text,runId,model,level) {
  const key = preparedKey(event,ctx,text);
  if (!key || !runId || model === "?") return;
  const old = preparedThinking.get(key);
  if (old && Date.now()-old.ts <= 5000 && (old.ambiguous || old.runId !== runId)) {
    preparedThinking.set(key,{ambiguous:true,ts:Date.now()});
    return;
  }
  if (preparedThinking.size >= 2048 && !preparedThinking.has(key)) preparedThinking.delete(preparedThinking.keys().next().value);
  preparedThinking.set(key,{runId,model,level,ts:Date.now(),deliveries:0});
}

function consumePrepared(event,ctx) {
  const key = preparedKey(event,ctx,event?.content);
  const item = key && preparedThinking.get(key);
  if (!item) return null;
  if ((ctx?.runId && ctx.runId !== item.runId) || (event?.runId && event.runId !== item.runId)) return null;
  if (item.ambiguous || !recentObservation(item,5000) || item.deliveries >= 3) return null;
  const ids = observationIdentity(event,ctx);
  if (!ids) return null;
  const latest = modelBySession.get(correlatedSession(event,ctx,ids));
  if (!ids.runId && latest && latest.runId !== item.runId) return null;
  // A native adapter can apply the sending hook more than once. Keep the
  // trusted prepared line for a bounded number of exact matches, rather
  // than discarding it on the first pass.
  item.deliveries++;
  return item;
}

const UNKNOWN_QUOTA = "W:**?%** ⬜⬜⬜⬜⬜ ~? ⚪";

function quotaPrefix(label) {
  if (label === "week") return "W";
  if (label === "5h") return "5h";
  // A reserved namespace makes arbitrary future window labels recognizable
  // on both delivery paths without treating ordinary body text as a header.
  const safe = String(label ?? "unknown").slice(0, 80).replace(/[^a-zA-Z0-9 ._-]/gu, "_").trim();
  return "Q[" + (safe || "unknown") + "]";
}

function validPercent(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function validReset(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 &&
    Number.isFinite(new Date(value).getTime());
}

function quotaLine(prefix, aggregate, subscriptions, fresh, api, now) {
  const members = subscriptions.map(row =>
    Array.isArray(row?.windows) ? row.windows.filter(w => w?.label === aggregate.label) : []);
  const complete = members.length > 0 && members.every(group => group.length === 1);
  const windows = complete ? members.map(group => group[0]) : [];
  const verified = fresh && complete && aggregate.comparable === true &&
    validPercent(aggregate.remainingPercent) && windows.every(w => validPercent(w.remainingPercent));
  const remaining = verified ? aggregate.remainingPercent : null;
  const reset = verified && validReset(aggregate.earliestResetAt) ?
    formatLocalTime(new Date(aggregate.earliestResetAt), api) : "?";
  if (remaining === null) return `${prefix}:**?%** ⬜⬜⬜⬜⬜ ~? ⚪`;
  const approximate = windows.some(w => w.usedPercent === 0);
  const shown = (approximate ? "≈" : "") + Math.round(remaining) + "%";
  const blocks = Math.round(remaining / 20);
  const color = remaining <= 5 ? "🟥" : remaining <= 30 ? "🟨" : "🟩";
  const paceInputs = windows.every(w => validReset(w.resetAt) &&
    Number.isFinite(w.durationMs) && w.durationMs > 0);
  const planned = paceInputs ? windows.reduce((sum, w) =>
    sum + Math.max(0, Math.min(100, (w.resetAt - now) / w.durationMs * 100)), 0) / windows.length : null;
  const pace = remaining <= 5 ? "🔴" : planned === null ? "⚪" : remaining >= planned ? "🟢" : "🟡";
  return `${prefix}:**${shown}** ${color.repeat(blocks)}${"⬜".repeat(5 - blocks)} ~${reset} ${pace}`;
}

function cachedHeaderInZone(data, api, now = Date.now()) {
  const generated = data?.cacheGeneratedAt;
  const age = now - generated;
  const fresh = typeof generated === "number" && Number.isFinite(generated) &&
    age >= -60_000 && age <= CACHE_MAX_AGE_MS;
  if (data?.schemaVersion === 2) {
    const rows = Array.isArray(data.subscriptions) ? data.subscriptions : [];
    const snapshots = Array.isArray(data.quotaWindows) ? data.quotaWindows : [];
    const complete = fresh && rows.length > 0 && rows.length === data.configuredCount &&
      rows.length === data.availableCount && Array.isArray(data.errors) && data.errors.length === 0;
    const lines = [];
    const seen = new Set();
    for (const window of snapshots) {
      if (!window || typeof window.label !== "string") continue;
      const prefix = quotaPrefix(window.label);
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      const ambiguous = snapshots.filter(w => w && quotaPrefix(w.label) === prefix).length !== 1;
      lines.push(quotaLine(prefix, window, rows, complete && !ambiguous, api, now));
    }
    return lines.join("\n") || UNKNOWN_QUOTA;
  }
  // Existing installations can retain a legacy weekly cache until refresh.
  if (!fresh || data?.complete !== true || typeof data.header !== "string" ||
      !data.header.trim()) return UNKNOWN_QUOTA;
  const header = data.header.trim();
  const stamp = Number(data.earliestResetAt);
  const reset = validReset(stamp) ? formatLocalTime(new Date(stamp), api) : "?";
  return header.replace(/~(?:\d{2}\.\d{2} \d{2}:\d{2}|\?)(?=\s|$)/u, "~" + reset);
}

async function readUsageHeader(api) {
  try {
    return cachedHeaderInZone(JSON.parse(await readFile(CACHE_FILE, "utf8")), api);
  } catch {
    // Fail closed to unknown quota data.
    return UNKNOWN_QUOTA;
  }
}

const DEFAULT_REPORT_TITLE = "OpenAI Usage Limits";
function reportTitle(api) {
  const title = String(api.pluginConfig?.reportTitle ?? "").trim();
  return title ? title.slice(0, 64) : DEFAULT_REPORT_TITLE;
}

function formatUsageTimestamp(ms, api) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) {
    return "unknown";
  }
  return formatLocalTime(new Date(Number(ms)), api);
}

function describePace(data) {
  switch (data.paceEmoji) {
    case "🟢": return "usage is on pace";
    case "🟡": return "usage is ahead of pace";
    case "🔴": return "critically low balance";
    default: return "pace unavailable";
  }
}

async function createLimitsReport(api, warning = "") {
  let data;
  try {
    data = JSON.parse(await readFile(CACHE_FILE, "utf8"));
  } catch {
    return "⚠️ Usage cache is unavailable. Check the cache refresh service.";
  }

  const stamp = Number(data.cacheGeneratedAt);
  const ageMs = Date.now() - stamp;
  const fresh = Number.isFinite(stamp) &&
    ageMs >= -60_000 && ageMs <= CACHE_MAX_AGE_MS;

  const report = [
    cachedHeaderInZone(data, api),
    "",
    `📊 ${reportTitle(api)}`,
    "",
  ];
  if (warning) report.push(warning, "");

  if (!fresh) {
    report.push("⚠️ Cache is stale. Showing last-known values.");
    report.push("");
  }

  const rows = Array.isArray(data.subscriptions) ? data.subscriptions : [];
  if (rows.length === 0) {
    report.push("No verified OpenAI subscriptions are available.");
  }

  for (const row of rows) {
    const profile = typeof row.profileId === "string"
      ? row.profileId : "unknown profile";
    const email = typeof row.email === "string" && row.email.includes("@")
      ? row.email : null;
    report.push(`💳 ${email || profile}`);
    report.push(`Plan: ${typeof row.plan === "string" ? row.plan : "unknown"}`);
    const windows = Array.isArray(row.windows) ? row.windows :
      [{ ...row, label: "week", durationMs: WEEK_MS }];
    for (const window of windows) {
      if (!window || typeof window !== "object") continue;
      const remaining = window.remainingPercent;
      const used = window.usedPercent;
      const label = String(window.label ?? "unknown").replace(/[\r\n]/gu, " ").slice(0, 80);
      report.push(`Window: ${label}`);
      report.push(`Remaining: ${Number.isFinite(remaining) ? (used === 0 ? "≈" : "") + remaining + "%" : "unknown"} · used: ${Number.isFinite(used) ? used + "%" : "unknown"}`);
      report.push(`Reset: ${formatUsageTimestamp(window.resetAt, api)} (${configuredTimeZone(api)})`);
      const resetAt = window.resetAt;
      const duration = window.durationMs;
      if (Number.isFinite(resetAt) && resetAt > 0 && Number.isFinite(remaining) &&
          Number.isFinite(duration) && duration > 0) {
        const planned = Math.max(0, Math.min(100, (resetAt - Date.now()) / duration * 100));
        const pace = remaining <= 5 ? "🔴" : remaining >= planned ? "🟢" : "🟡";
        report.push(`On-pace target: ${planned.toFixed(1)}% ${pace}`);
      }
    }
    report.push("");
  }

  if (data.complete === true && Number.isFinite(Number(data.overallPercent))) {
    const overall = Number(data.overallPercent);
    const approx = rows.some((row) => Number(row.usedPercent) === 0) ? "≈" : "";
    report.push(`Weekly remaining: ${approx}${overall}%`);
    report.push(`Pace: ${data.paceEmoji ?? "⚪"} ${describePace(data)}`);
    if (Number.isFinite(Number(data.plannedRemainingPercent))) {
      report.push(`Planned remaining: ${data.plannedRemainingPercent}%`);
    }
    report.push(`Next reset: ${formatUsageTimestamp(data.earliestResetAt, api)}`);
  } else {
    report.push("Weekly remaining: unknown (insufficient verified data)");
  }

  for (const window of (Array.isArray(data.quotaWindows) ? data.quotaWindows : [])) {
    if (window.label === "week") continue;
    const value = window.comparable === true && Number.isFinite(window.remainingPercent)
      ? `${window.remainingPercent.toFixed(1)}% (mean of matching accounts)` : "not comparable";
    report.push(`Combined ${String(window.label).slice(0, 80)}: ${value}`);
  }
  report.push(`Available subscriptions: ${rows.length}`);
  const excludedRows = Array.isArray(data.errors) ? data.errors : [];
  if (excludedRows.length > 0) {
    report.push(`Unavailable profiles/sources: ${excludedRows.length} (excluded from percentages)`);
    for (const error of excludedRows) {
      report.push(`• ${String(error.profileId ?? error.stage ?? "unknown").slice(0, 128)}`);
    }
  }
  report.push(`Snapshot: ${formatUsageTimestamp(stamp, api)} (${configuredTimeZone(api)})`);

  return report.join("\n");
}

async function makeLimitsImage(api) {
  await mkdir(IMAGE_DIR, { recursive: true, mode: 0o700 });

  // Best-effort cleanup; never delete other users' or differently named files.
  try {
    for (const entry of await readdir(IMAGE_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !/^limits-[a-f0-9-]{36}\.png$/u.test(entry.name)) {
        continue;
      }
      const fullPath = path.join(IMAGE_DIR, entry.name);
      const age = Date.now() - (await stat(fullPath)).mtimeMs;
      if (age > 24 * 60 * 60 * 1000) {
        await unlink(fullPath);
      }
    }
  } catch {
    // Stale media cleanup is not required for this reply.
  }

  const file = path.join(IMAGE_DIR, `limits-${randomUUID()}.png`);
  await runFile("python3", [RENDERER, CACHE_FILE, file, reportTitle(api), configuredTimeZone(api)], {
    timeout: 30_000,
    maxBuffer: 1024 * 32,
  });
  return file;
}

function ownerChatId(ctx) {
  const raw = String(ctx.senderId ?? "").trim();
  if (/^\d+$/.test(raw)) {
    return raw;
  }
  const fromSender = /^telegram:(\d+)$/u.exec(raw);
  if (fromSender) {
    return fromSender[1];
  }
  return /^telegram:(\d+)$/u.exec(String(ctx.from ?? "").trim())?.[1];
}

async function deliverLimitsImage(api, ctx) {
  let file;
  try {
    file = await makeLimitsImage(api);
  } catch (error) {
    api.logger.warn?.(`limits PNG render failed: ${error?.message ?? error}`);
    return { text: await createLimitsReport(api, "⚠️ PNG rendering failed; sending a text report instead.") };
  }

  const usageLine = await readUsageHeader(api);
  const caption = `${usageLine}\n\n📊 ${reportTitle(api)} · infographic`;

  // Same channel adapter path as the built-in device-pair QR command.
  // Explicit local root ensures the generated image is allowed to be read.
  const to = ownerChatId(ctx);
  if (!to) {
    return { text: caption, mediaUrl: file };
  }
  try {
    const adapter = await api.runtime.channel.outbound.loadAdapter("telegram");
    if (adapter?.sendMedia) {
      await adapter.sendMedia({
        cfg: api.config,
        to,
        text: caption,
        mediaUrl: file,
        mediaLocalRoots: [IMAGE_DIR],
        ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
      });
      return { suppressReply: true };
    }
  } catch (error) {
    api.logger.warn?.(`limits PNG delivery failed: ${error?.message ?? error}`);
    return { text: await createLimitsReport(api, "⚠️ Could not send the image to Telegram.") };
  }
  // SDK fallback when the adapter has no direct media sender.
  return { text: caption, mediaUrl: file };
}

async function makeAnalyticsImages(api) {
  await mkdir(IMAGE_DIR, { recursive: true, mode: 0o700 });
  try {
    for (const entry of await readdir(IMAGE_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !/^limits-analytics-(?:groups|topics)-[a-f0-9-]{36}\.png$/u.test(entry.name)) continue;
      const existing = path.join(IMAGE_DIR, entry.name);
      if (Date.now() - (await stat(existing)).mtimeMs > 24 * 60 * 60 * 1000) await unlink(existing);
    }
  } catch {
    // Cleanup is best effort.
  }
  const id = randomUUID();
  const groups = path.join(IMAGE_DIR, "limits-analytics-groups-" + id + ".png");
  const topics = path.join(IMAGE_DIR, "limits-analytics-topics-" + id + ".png");
  await runFile("python3", [ANALYTICS_RENDERER, groups, topics, "--timezone", configuredTimeZone(api)], {
    timeout: 95_000,
    maxBuffer: 64 * 1024,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  return { groups, topics };
}

const LIMITS_HELP = "Usage: /limits | /limits quota | /limits projects | /limits topics | /limits users | /limits text";
const LIMITS_USERS = "Individual token attribution is unavailable for authors sharing one topic history. Use /limits projects or /limits topics for aggregate usage.";
let analyticsInProgress = false;

async function deliverLimitsWithAnalytics(api, ctx, mode) {
  if (mode === "users") return { text: LIMITS_USERS };
  if (mode === "text") return { text: await createLimitsReport(api) };
  if (mode === "quota") return deliverLimitsImage(api, ctx);
  if (analyticsInProgress) return { text: "Usage analytics is already running. Try again shortly." };
  analyticsInProgress = true;
  try {
    const original = mode === "all" ? await deliverLimitsImage(api, ctx) : null;
    // Preserve the quota fallback when direct media delivery is unavailable.
    if (original && original.suppressReply !== true) return original;
    const to = ownerChatId(ctx);
    if (!to) return { text: "Private report destination is unavailable." };
    let adapter;
    try {
      adapter = await api.runtime.channel.outbound.loadAdapter("telegram");
      if (!adapter?.sendMedia) return { text: "Analytics media delivery is unavailable." };
    } catch {
      return { text: "Analytics media delivery is unavailable." };
    }
    let images;
    try {
      images = await makeAnalyticsImages(api);
    } catch {
      // Do not log subprocess output: it may include private session data.
      api.logger?.warn?.("limits analytics unavailable");
      return { text: "Session analytics is unavailable. Try /limits projects or /limits topics later." };
    }
    const chosen = mode === "projects" ? [["groups", "Groups & Projects"]]
      : mode === "topics" ? [["topics", "Topics & Trends"]]
      : [["groups", "Groups & Projects"], ["topics", "Topics & Trends"]];
    const commandHeader = (await readUsageHeader(api)) + "\n\n";
    const failed = [];
    for (const [which, title] of chosen) {
      try {
        await adapter.sendMedia({
          cfg: api.config,
          to,
          text: commandHeader + "📊 " + title + " · today and retained history. Partial data is marked.",
          mediaUrl: images[which],
          mediaLocalRoots: [IMAGE_DIR],
          ...(ctx.accountId ? { accountId: ctx.accountId } : {}),
        });
      } catch {
        failed.push(title);
      }
    }
    if (failed.length) return { text: "Analytics delivery failed: " + failed.join(", ") + ". Try again later." };
    return { suppressReply: true };
  } finally {
    analyticsInProgress = false;
  }
}

function isDirectOwnerCommand(ctx, ownerTelegramId) {
  const from = String(ctx.from ?? "").trim();
  const sessionKey = String(ctx.sessionKey ?? "").trim();
  const isGroup = from.startsWith("telegram:group:") ||
    sessionKey.includes(":telegram:group:");
  const isDirect = /^telegram:\d+$/.test(from) ||
    sessionKey.includes(":telegram:direct:");
  // Telegram may supply the sender as either a numeric id or telegram:<id>.
  const senderIdRaw = String(ctx.senderId ?? "").trim();
  const senderId = /^telegram:(\d+)$/.exec(senderIdRaw)?.[1] ?? senderIdRaw;

  return ctx.channel === "telegram" &&
    ctx.isAuthorizedSender === true &&
    ctx.messageThreadId == null &&
    !isGroup && isDirect &&
    /^\d+$/.test(ownerTelegramId) &&
    senderId === ownerTelegramId;
}

function stripOldHeader(text) {
  return stripAnswerHeader(text);
}

function isQuotaReport(text) {
  const original = String(text ?? "");
  const body = stripAnswerHeader(original);
  return original !== body && /^📊(?: |$)/u.test(body) &&
    /^\s*(?:W|5h|Q\[[a-zA-Z0-9 ._-]+\]):/u.test(original);
}

function isPrivateReportRoute(event, ctx, ownerId) {
  const owner = String(ownerId ?? "").trim();
  if (!/^[0-9]+$/u.test(owner)) return false;
  if (ctx?.messageThreadId != null || event?.threadId != null) return false;
  const ids = [];
  for (const key of [ctx?.sessionKey,event?.sessionKey]) {
    if (!key) continue;
    const match = /:telegram:direct:([0-9]+)$/u.exec(String(key));
    if (!match) return false;
    ids.push(match[1]);
  }
  for (const target of [ctx?.from, event?.to, ctx?.conversationId]) {
    if (!target) continue;
    const match = /^(?:telegram:)?([0-9]+)$/u.exec(String(target));
    if (!match) return false;
    ids.push(match[1]);
  }
  return ids.length > 0 && ids.every(id=>id===owner);
}

function resolveActualModel(event, runId, ctx) {
  const ids = observationIdentity(event, ctx);
  if (!ids) return "?";
  const direct = observedRef(event.usageState);
  if (direct) return direct;
  const record = runId && modelByRun.get(runId);
  if (recentObservation(record,RUN_RETENTION_MS) &&
      (!ids.sessionKey || !record.sessionKey || ids.sessionKey === record.sessionKey)) return record.ref;
  return "?";
}

// Use the exact run when it is carried through the group dispatch path.
// Only older native adapters lacking runId may use a unique recent
// observation from the exact session or unambiguous chat/thread route.
function correlatedSession(event,ctx,ids) {
  if (ids.sessionKey) return ids.sessionKey;
  const record = ids.runId && modelByRun.get(ids.runId);
  if (recentObservation(record,RUN_RETENTION_MS) && record.sessionKey) return record.sessionKey;
  const scope = topicForReply(event,ctx);
  const chat = String(ctx?.conversationId ?? event?.to ?? "");
  const direct = /^(?:telegram:)?(\d+)$/u.exec(chat);
  const suffix = scope ? ":"+scope : direct ? ":telegram:direct:"+direct[1] : null;
  if (!suffix) return null;
  const keys = [...modelBySession.entries()].filter(([key,entry])=>
    key.endsWith(suffix) && recentObservation(entry,45_000) &&
    (!ids.runId || entry.runId === ids.runId)).map(([key])=>key);
  return keys.length === 1 ? keys[0] : null;
}

function resolveSessionObservation(ctx, event) {
  const ids = observationIdentity(event, ctx);
  if (!ids) return null;
  const {sessionKey,runId} = ids;
  if (runId) {
    const record = modelByRun.get(runId);
    if (recentObservation(record,RUN_RETENTION_MS) &&
        (!sessionKey || !record.sessionKey || sessionKey === record.sessionKey)) return record;
    return null;
  }
  const session = correlatedSession(event,ctx,ids);
  const record = session && modelBySession.get(session);
  return recentObservation(record,45_000) ? record : null;
}

function isServiceNotice(text) {
  const body = stripAnswerHeader(text).trimStart();
  return /^↪️\s*Model Fallback/u.test(body) ||
    /^💾 Learned: (?:created|updated|archived) \x60[^\x60\r\n]+\x60[\s\S]*\. Say "undo" to revert this skill change\.$/u.test(body.trim());
}

// For /header, the Telegram adapter's sender and topic are the scope.
// Do not use OpenClaw's agent/owner allowlist: normal topic members may not
// have isAuthorizedSender=true. /limits keeps its separate owner-only check.
function isTopicHeaderParticipant(ctx) {
  const sender = String(ctx?.senderId ?? "").trim().replace(/^telegram:/u, "");
  return ctx?.channel === "telegram" &&
    /^[1-9][0-9]{0,18}$/u.test(sender) &&
    topicForCommand(ctx) !== null;
}

function formatTopicHeaderStatus(settings) {
  return "Header for this topic: W " + (settings.w ? "on" : "off") +
    ", M " + (settings.m ? "on" : "off") +
    "\nCommands: /header status | w on/off | m on/off | on | off | reset";
}

function isHeaderCommandReply(text) {
  const body = stripAnswerHeader(text).trim();
  return /^Header for this topic: W (?:on|off), M (?:on|off)\nCommands: \/header status \| w on\/off \| m on\/off \| on \| off \| reset$/u.test(body) ||
    ["Use /header from a Telegram user inside a recognized forum topic.",
     "Run /header inside a recognized Telegram forum topic.",
     "Usage: /header status | w on/off | m on/off | on | off | reset",
     "Header settings could not be read or saved. No change was confirmed.",
     "⚠️ This command is no longer available after the plugin registry changed. Please try again.",
     "⚠️ This command selection is no longer valid. Please try again.",
     LIMITS_HELP, LIMITS_USERS, "Usage analytics is already running. Try again shortly.",
      "⚠️ Usage cache is unavailable. Check the cache refresh service.",
     "Private report destination is unavailable.", "Analytics media delivery is unavailable.",
     "Session analytics is unavailable. Try /limits projects or /limits topics later.",
     "⛔ /limits is available only to the authorized owner in a private chat. Configure ownerTelegramId."].includes(body) ||
    /^Analytics delivery failed: (?:Groups & Projects|Topics & Trends)(?:, Topics & Trends)?\. Try again later\.$/u.test(body);
}

// The quota block describes the OpenAI subscriptions, not unrelated
// providers. A known non-OpenAI route never displays those quotas.
// Unknown group routes preserve the explicit per-topic preference.
function quotaMatchesModel(model) {
  return model === "?" || /^(?:openai|openai-codex|codex)\//u.test(model);
}

async function renderTopicReplyHeader({ api, event, ctx, store, modelLine, model }) {
  const scope = topicForReply(event, ctx);
  let settings;
  if (scope) {
    try {
      settings = await store.read(scope);
    } catch {
      // A broken preference file must not disclose quota or bypass a topic-off rule.
      settings = NO_LINES;
    }
  } else {
    // Unknown topic routes must not inherit another topic's preferences.
    const session = String(ctx?.sessionKey ?? event?.sessionKey ?? "");
    const privateOwner = isPrivateReportRoute(event,ctx,api.pluginConfig?.ownerTelegramId);
    settings = privateOwner ? {w:true,m:true} :
      /:telegram:direct:[0-9]+$/u.test(session) ? DEFAULT_LINES : NO_LINES;
  }
  const lines = [];
  // W is a shared, opt-in topic display, not a per-sender entitlement.
  if (settings.w && quotaMatchesModel(model)) lines.push(await readUsageHeader(api));
  if (settings.m) { const model = modelLine(); if (model) lines.push(model); }
  return lines.join("\n\n");
}

export default definePluginEntry({
  id: "telegram-response-header",
  name: "Telegram Response Header",
  description: "Adds deterministic W/M headers to final Telegram agent replies.",

  register(api) {
    // Metadata-only correlation; never infer the sender from the last
    // message in a shared Telegram group or topic.
    const replyAudience = createReplyAudienceTracker();
    const topicHeaderStore = createTopicHeaderStore(HEADER_TOPICS_FILE);
    // Temporary, opt-in metadata-only investigation of the native direct
    // delivery path. Remove before publishing the release.
    let traceUntil = 0, traceCount = 0;
    void readFile(path.join(os.homedir(), ".openclaw", "telegram-response-header-trace-until"), "utf8")
      .then(value => {
        const expires = Number(value.trim());
        if (Number.isFinite(expires) && expires > Date.now() && expires <= Date.now() + 15*60*1000) traceUntil = expires;
      }).catch(() => {});
    function trace(stage,event,ctx,extra = {}) {
      if (Date.now() >= traceUntil || traceCount >= 160) return;
      try {
        const key = String(ctx?.sessionKey ?? event?.sessionKey ?? "");
        const clean = value => typeof value === "string" ? value.slice(0,160) : undefined;
        const run = clean(event?.runId ?? ctx?.runId);
        const row = {
          stage, run, scope: key.includes(":telegram:direct:") ? "direct" :
            key.includes(":telegram:group:") ? "group" : "unknown",
          sessionPresent: Boolean(key),
          conflictingRun: Boolean(event?.runId && ctx?.runId && event.runId !== ctx.runId),
          ref: clean(observedRef(event)),
          effort: normalizeThinking(event?.reasoningEffort),
          usageRef: clean(observedRef(event?.usageState)),
          usageEffort: normalizeThinking(event?.usageState?.reasoningEffort),
          kind: clean(event?.kind),
          ...extra,
        };
        traceCount++;
        api.logger?.info?.("HEADER_METADATA_TRACE " + JSON.stringify(row));
      } catch {}
    }
    // Codex can send a visible block before the turn accounting snapshot
    // exists. Its host lifecycle event carries the actual turn/start effort.
    // Accept only a matching observed model and exact run with a known
    // canonical session. The host can omit sessionKey on this lifecycle
    // event; recover it from the exact run's prior LLM observation, never
    // from a previous turn, the latest session, or configured defaults.
    api.agent?.events?.registerAgentEventSubscription?.({
      id: "codex-turn-effort",
      description: "Observe the reasoning effort submitted at Codex turn start",
      streams: ["codex_app_server.lifecycle"],
      handle(event) {
        if (event?.stream !== "codex_app_server.lifecycle" ||
            event.data?.phase !== "turn_starting") return;
        const record = modelByRun.get(event.runId);
        const model = event.data.model;
        const a = event.data.effort;
        const b = event.data.collaborationEffort;
        const raw = b ?? a;
        const level = raw === "none" ? "Off" : normalizeThinking(raw);
        const accepted = Boolean(
          recentObservation(record,RUN_RETENTION_MS) &&
          typeof record.sessionKey === "string" && record.sessionKey &&
          (event.sessionKey == null || event.sessionKey === record.sessionKey) &&
          (record.phase === "input" || record.phase === "started") &&
          /^(?:openai|openai-codex|codex)\//u.test(record.ref) &&
          typeof model === "string" && record.ref.slice(record.ref.indexOf("/") + 1) === model &&
          (a == null || b == null || a === b) &&
          level !== "?" &&
          Number.isFinite(event.ts) && event.ts >= record.ts
        );
        trace("codex_turn_starting",{
          runId:event.runId,sessionKey:event.sessionKey,
          resolvedRef:record?.ref,reasoningEffort:raw === "none" ? "off" : raw
        },{}, {accepted,level,
          sessionRecovered: accepted && event.sessionKey == null,
          observationPhase:record?.phase});
        if (!accepted) return;
        rememberThinking({runId:event.runId,resolvedRef:record.ref,reasoningEffort:level});
        cleanupMaps();
      },
    });
    api.on("message_received", (event, ctx) => replyAudience.remember(event, ctx));
    api.on("before_dispatch", (event, ctx) => replyAudience.remember(event, ctx));

    api.registerCommand({
      name: "limits",
      description: "Private OpenAI quota and session usage reports",
      channels: ["telegram"],
      requireAuth: true,
      acceptsArgs: true,
      handler: async (ctx) => {
        const ownerTelegramId = String(api.pluginConfig?.ownerTelegramId ?? "").trim();
        if (!isDirectOwnerCommand(ctx, ownerTelegramId)) {
          return { text: "⛔ /limits is available only to the authorized owner in a private chat. Configure ownerTelegramId." };
        }
        const mode = String(ctx.args ?? "").trim().toLowerCase() || "all";
        if (!["all", "quota", "projects", "topics", "users", "text"].includes(mode)) return { text: LIMITS_HELP };
        return await deliverLimitsWithAnalytics(api, ctx, mode);
      },
    });

    api.registerCommand({
      name: "header",
      description: "Let any Telegram forum topic participant configure W/M lines",
      channels: ["telegram"],
      requireAuth: false,
      acceptsArgs: true,
      handler: async (ctx) => {
        // The message must originate from a Telegram group topic with an
        // identifiable sender, even when the sender is not an OpenClaw owner.
        if (!isTopicHeaderParticipant(ctx)) {
          return { text: "Use /header from a Telegram user inside a recognized forum topic." };
        }
        const scope = topicForCommand(ctx);
        if (!scope) {
          return { text: "Run /header inside a recognized Telegram forum topic." };
        }
        const action = parseHeaderAction(ctx.args);
        if (!action) {
          return { text: "Usage: /header status | w on/off | m on/off | on | off | reset" };
        }
        try {
          const settings = action.type === "status"
            ? await topicHeaderStore.read(scope)
            : await topicHeaderStore.change(scope, action);
          return { text: formatTopicHeaderStatus(settings) };
        } catch {
          api.logger?.warn?.("Telegram header topic settings are unavailable");
          return { text: "Header settings could not be read or saved. No change was confirmed." };
        }
      },
    });

    // A model call can stream its Telegram reply before llm_output fires.
    // llm_input is emitted at turn/start and records the attempted model; a
    // subsequent fallback attempt overwrites the same session's observation.
    // Only metadata is retained, never the prompt or conversation history.
    api.on("llm_input", (event, ctx) => {
      trace("llm_input",event,ctx);
      if (event.runId) thinkingByRun.delete(event.runId);
      rememberModel(event,ctx,"input");
      cleanupMaps();
    });

    api.on("llm_output", (event, ctx) => {
      trace("llm_output",event,ctx);
      if (observationIdentity(event,ctx)) {
        rememberModel(event,ctx,"output");
        rememberThinking(event);
      }
      cleanupMaps();
    });

    // The final-delivery fallback must cover Telegram's provider-owned route.
    api.on("message_sending", async (event, ctx) => {
      const channel = event?.metadata?.channel ?? event?.channel ??
        ctx?.messageProvider ?? ctx?.channel ?? ctx?.channelId;
      if (channel !== "telegram" || typeof event.content !== "string") return;
      const content = event.content;
      if (!content.trim()) return;
      if (isHeaderCommandReply(content)) {
        const body = stripAnswerHeader(content).trimStart();
        return body === content ? undefined : { content: body };
      }
      const owner = replyAudience.isOwnerReply(event, ctx, api.pluginConfig?.ownerTelegramId);
      const authenticatedOwnerCommand = Boolean(ctx) &&
        isDirectOwnerCommand(ctx, String(api.pluginConfig?.ownerTelegramId ?? "").trim());
      // A report-shaped body alone is not proof of authorization.
      if ((isPrivateReportRoute(event, ctx, api.pluginConfig?.ownerTelegramId) &&
          (authenticatedOwnerCommand || owner || (!ctx?.senderId && !event?.senderId))) &&
        isQuotaReport(content)) return;
      // Provider status/fallback notices are not model-generated answers.
      if (isServiceNotice(content)) {
        const body = stripAnswerHeader(content).trimStart();
        return body === content ? undefined : { content: body };
      }
      const prepared = consumePrepared(event,ctx);
      const observation = resolveSessionObservation(ctx,event);
      const observed = prepared?.model ?? observation?.ref ?? "?";
      const runId = prepared?.runId ?? observation?.runId ?? ctx?.runId ?? event?.runId;
      const knownLevel = thinkingForReply(event,runId,observed);
      const level = knownLevel !== "?" ? knownLevel : prepared?.level ?? "?";
      trace("message_sending",event,ctx,{observed,level,correlatedRun:runId,prepared:Boolean(prepared),observationPhase:observation?.phase});
      const header = await renderTopicReplyHeader({
        api, event, ctx, store: topicHeaderStore, model:observed,
        modelLine: () => observed !== "?" ? modelLineWithVersion(observed,true,api,level) : "",
      });
      const body = stripAnswerHeader(content).trimStart();
      const finalText = header ? header + "\n\n" + body : body;
      return finalText === content ? undefined : { content: finalText };
    });

    // The first streamed Telegram block may be delivered before the
    // model_call_ended hook fires. Capture the active model early; the latest
    // model_call_started event wins if the runtime falls back.
    api.on("model_call_started", (event, ctx) => {
      trace("model_call_started",event,ctx);
      if (event.runId) thinkingByRun.delete(event.runId);
      rememberModel(event,ctx,"started");
      cleanupMaps();
    });

    api.on("model_call_ended", (event, ctx) => {
      trace("model_call_ended",event,ctx);
      if (event.outcome === "completed" || event.outcome === "error") {
        rememberModel(event,ctx,event.outcome === "completed" ? "ended" : "error");
      }
      cleanupMaps();
    });

    api.on("reply_payload_sending", async (event, ctx) => {
      const channel = event.channel ?? ctx?.messageProvider ?? ctx?.channel ?? ctx?.channelId;
      if (channel !== "telegram") {
        return;
      }

      // OpenClaw 2026.10.x can deliver the only visible reply as a
      // streaming "block". Waiting exclusively for "final" omits W/M
      // headers from those Telegram replies, especially in direct chats.
      if (event.kind !== "final" && event.kind !== "block") {
        return;
      }

      if (
        typeof event.payload?.text !== "string" ||
        !event.payload.text.trim()
      ) {
        return;
      }

      if (isHeaderCommandReply(event.payload.text) || isServiceNotice(event.payload.text)) {
        const body = stripAnswerHeader(event.payload.text).trimStart();
        return body === event.payload.text ? undefined : { payload: { ...event.payload, text: body } };
      }

      // Avoid prefixing stream/status lanes that are not an answer.
      if (
        event.payload.isReasoning === true ||
        event.payload.isCommentary === true ||
        event.payload.isStatusNotice === true ||
        event.payload.isCompactionNotice === true ||
        event.payload.isFallbackNotice === true
      ) {
        return;
      }

      const owner = replyAudience.isOwnerReply(event, ctx, api.pluginConfig?.ownerTelegramId);
      const authenticatedOwnerCommand = Boolean(ctx) &&
        isDirectOwnerCommand(ctx, String(api.pluginConfig?.ownerTelegramId ?? "").trim());
      // Only an authenticated owner command may retain its own W/M header.
      // A report-shaped body without owner evidence must be sanitized.
      if ((isPrivateReportRoute(event, ctx, api.pluginConfig?.ownerTelegramId) &&
          (authenticatedOwnerCommand || owner || (!ctx?.senderId && !event?.senderId))) &&
        isQuotaReport(event.payload.text)) {
        return;
      }

      // OpenClaw 2026.10.x may omit runId for some inbound/durable
      // delivery paths. Do not suppress the header in that case.
      const runId = event.runId || ctx?.runId;
      cleanupMaps();

      trace("reply_payload_sending",event,ctx,{alreadyPrefixed:Boolean(runId && prefixedRuns.has(runId))});
      if (runId && prefixedRuns.has(runId)) {
        return;
      }

      const model = resolveActualModel(event, runId, ctx);
      const level = thinkingForReply(event,runId,model);
      trace("reply_payload_resolved",event,ctx,{observed:model,level,correlatedRun:runId});
      if (observedRef(event.usageState) && model !== "?") {
        rememberModel({resolvedRef:model,runId,sessionKey:event.sessionKey},ctx,"reply");
        if (normalizeThinking(event.usageState?.reasoningEffort) !== "?") {
          rememberThinking({resolvedRef:model,runId,reasoningEffort:event.usageState.reasoningEffort});
        }
      }
      const header = await renderTopicReplyHeader({
        api, event, ctx, store: topicHeaderStore, model,
        modelLine: () => model !== "?" ? modelLineWithVersion(model,true,api,level) : "",
      });

      const body = stripAnswerHeader(event.payload.text).trimStart();
      const finalText = header ? header + "\n\n" + body : body;
      if (header.split("\n").some(line=>line.startsWith("M:"))) {
        rememberPrepared(event,ctx,finalText,runId,model,level);
      }
      if (finalText === event.payload.text) return;

      // Dedupe only when correlation is known. Do not memoize a
      // session key as a run id: it would suppress future replies.
      if (runId) {
        prefixedRuns.set(runId, Date.now());
      }

      return {
        payload: {
          ...event.payload,
          text: finalText,
        },
      };
    });
  },
});
