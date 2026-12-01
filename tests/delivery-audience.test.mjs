import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import {
  DEFAULT_LINES, NO_LINES, createTopicHeaderStore,
  parseHeaderAction, topicForCommand, topicForReply,
} from "../plugin/topic-header-settings.mjs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { promisify } from "node:util";
import {
  createReplyAudienceTracker,
  stripAnswerHeader,
  compactModelLine,
} from "../plugin/reply-audience.mjs";

const OWNER = "111111111";
const OTHER = "222222222";
const SESSION = "agent:main:telegram:group:-100123:topic:17";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(path.join(root, "plugin/index.js"), "utf8");

function harness(options = {}) {
  // Evaluate the real plugin body against a minimal OpenClaw event mock.
  const fakeHome = mkdtempSync(path.join(os.tmpdir(), "header-delivery-test-"));
  // Never connect to a real Gateway, Telegram, files or OAuth profiles.
  const body = source.slice(source.indexOf("const CACHE_FILE = path.join("))
    .replace("export default definePluginEntry(", "globalThis.pluginEntry = definePluginEntry(");
  const fakeCache = JSON.stringify({
    complete: true,
    header: "W:**73%** [synthetic]",
    cacheGeneratedAt: Date.now(),
    ...options.cache,
  });
  const sent = [], executions = [];
  const context = {
    process: { env: options.env || {} },
    os: { homedir: () => fakeHome },
    path,
    DEFAULT_LINES, NO_LINES, createTopicHeaderStore,
    parseHeaderAction, topicForCommand, topicForReply,
    promisify,
    execFile: (_file, args, _opts, callback) => {
      executions.push([...args]);
      if (options.failAnalytics && args[0].endsWith("render-limits-analytics")) callback(new Error("synthetic renderer failure"));
      else if (options.failQuota && args[0].endsWith("render-limits-png")) callback(new Error("synthetic quota renderer failure"));
      else callback(null, "", "");
    },
    randomUUID: () => "synthetic",
    readFile: async () => fakeCache,
    mkdir: async () => {},
    readdir: async () => [],
    stat: async () => ({ mtimeMs: Date.now() }),
    unlink: async () => {},
    definePluginEntry: (entry) => entry,
    createReplyAudienceTracker,
    stripAnswerHeader,
    compactModelLine,
    Date,
    Intl,
  };
  vm.runInNewContext(body, context, { timeout: 2000 });
  const hooks = new Map();
  const commands = new Map();
  const subscriptions = new Map();
  const api = {
    pluginConfig: { ownerTelegramId: OWNER, ...options.pluginConfig },
    logger: { warn() {} },
    ...(options.noAgentEvents ? {} : {agent:{events:{registerAgentEventSubscription(subscription) {
      assert.equal(subscriptions.has(subscription.id),false);
      subscriptions.set(subscription.id,subscription);
    }}}}),
    runtime: { channel: { outbound: { loadAdapter: async () => ({ sendMedia: async (params) => {
      if (options.failDelivery && params.mediaUrl.includes(options.failDelivery)) throw new Error("synthetic delivery failure");
      sent.push(params);
    } }) } } },
    on(name, fn) {
      assert.equal(hooks.has(name), false, "Duplicate hook: " + name);
      hooks.set(name, fn);
    },
    registerCommand(command) { commands.set(command.name, command); },
  };
  context.pluginEntry.register(api);
  return {
    api, sent, executions,
    async agentEvent(event) {
      for (const subscription of subscriptions.values()) {
        if (subscription.streams.includes(event.stream)) await subscription.handle(event,{});
      }
    },
    on: (name, event, ctx) => {
      assert.ok(hooks.has(name), "Missing hook: " + name);
      return hooks.get(name)(event, ctx);
    },
    command: (name, ctx) => {
      assert.ok(commands.has(name), "Missing slash command: " + name);
      return commands.get(name).handler(ctx);
    },
    commandRegistration: (name) => commands.get(name),
  };
}

function ownerTopicCommand(args = "", sender = OWNER) {
  return {
    channel: "telegram", isAuthorizedSender: true, senderId: sender,
    from: "telegram:group:-100123", messageThreadId: 17,
    sessionKey: SESSION, args,
  };
}

function input(sender, id, sessionKey = SESSION) {
  return {
    event: { channel: "telegram", senderId: sender, runId: id, messageId: id + "-msg" },
    ctx: { channelId: "telegram", senderId: sender, runId: id, messageId: id + "-msg", sessionKey },
  };
}

async function incoming(h, sender, id) {
  const { event, ctx } = input(sender, id);
  await h.on("message_received", event, ctx);
}

test("reply_payload_sending: W/M are shared across participants", async () => {
  const h = harness();
  await h.command("header", ownerTopicCommand("w on"));
  await incoming(h, OWNER, "r-owner");
  await incoming(h, OTHER, "r-other");
  const event = (runId) => ({
    kind: "final",
    channel: "telegram",
    runId,
    usageState: { resolvedRef: "openai/demo-model" },
    payload: { text: "Answer" },
  });
  const owner = await h.on("reply_payload_sending", event("r-owner"), {
    channelId: "telegram", runId: "r-owner", sessionKey: SESSION,
  });
  const other = await h.on("reply_payload_sending", event("r-other"), {
    channelId: "telegram", runId: "r-other", sessionKey: SESSION,
  });
  assert.match(owner.payload.text, /^W:\*\*73%\*\*.*\n\nM:\*\*demo-model\*\*-\?\./);
  // The actual observed model must retain the documented update timestamp.
  assert.match(owner.payload.text, /M:\*\*demo-model\*\*-\?\. \*\*Upd\*\* \d{2}\.\d{2} \d{2}:\d{2}/);
  assert.match(other.payload.text, /M:\*\*demo-model\*\*-\?\. \*\*Upd\*\* \d{2}\.\d{2} \d{2}:\d{2}/);
  assert.match(other.payload.text, /^W:\*\*73%\*\*/);
});

test("agreed compact observed model format omits provider prefix and duplicate version", async () => {
  const h = harness();
  await h.command("header", ownerTopicCommand("w on"));
  await incoming(h, OWNER, "v-owner");
  await incoming(h, OTHER, "v-other");

  const owner = await h.on("reply_payload_sending", {
    kind: "final", channel: "telegram", runId: "v-owner",
    usageState: { resolvedRef: "openai/gpt-6.2-sol" },
    payload: { text: "Versioned answer" },
  }, { channelId: "telegram", sessionKey: SESSION, runId: "v-owner" });

  assert.match(owner.payload.text, /^W:/);
  assert.match(owner.payload.text,
    /M:gpt\*\*\u200b-6\.2-sol\*\*-\?\. \*\*Upd\*\* \d{2}\.\d{2} \d{2}:\d{2}/);

  const other = await h.on("reply_payload_sending", {
    kind: "final", channel: "telegram", runId: "v-other",
    usageState: { resolvedRef: "openai/model-alias" },
    payload: { text: "Unversioned answer" },
  }, { channelId: "telegram", sessionKey: SESSION, runId: "v-other" });

  assert.match(other.payload.text, /\n\nM:\*\*model-alias\*\*-\?\. \*\*Upd\*\* /);
  assert.doesNotMatch(other.payload.text, / · v\d/);
  assert.match(other.payload.text, /^W:/);
});

test("version 6.2 is explicit in native message_sending model observations", async () => {
  const h = harness();
  await incoming(h, OTHER, "v-message");
  await h.on("llm_input", {
    provider: "openai", model: "gpt-6.2-sol", runId: "v-message",
  }, { sessionKey: SESSION });

  const result = await h.on("message_sending", {
    metadata: { channel: "telegram" }, content: "Hello",
  }, { channelId: "telegram", runId: "v-message", sessionKey: SESSION });

  assert.match(result.content,
    /^M:gpt\*\*\u200b-6\.2-sol\*\*-\?\. \*\*Upd\*\* /);
  assert.doesNotMatch(result.content, /^W:/);
});

test("message_sending: W is shared, stale W is replaced even without sender metadata", async () => {
  const h = harness();
  await h.command("header", ownerTopicCommand("w on"));
  await incoming(h, OWNER, "a-owner");
  await incoming(h, OTHER, "a-other");
  const event = (text) => ({
    metadata: { channel: "telegram" },
    content: text,
  });
  const owner = await h.on("message_sending", event("Owner answer"), {
    channelId: "telegram", runId: "a-owner", sessionKey: SESSION,
  });
  const other = await h.on("message_sending", event("Other answer"), {
    channelId: "telegram", runId: "a-other", sessionKey: SESSION,
  });
  const unknown = await h.on("message_sending",
    event("W:old\nM:**openai/demo-model**\n\nUnknown answer"),
    { channelId: "telegram", sessionKey: SESSION });
  assert.match(owner.content, /^W:\*\*73%\*\*/);
  assert.match(other.content, /^W:\*\*73%\*\*/);
  assert.equal(unknown.content, "W:**73%** [synthetic]\n\nUnknown answer");
});

test("default W off, M on; any topic participant can change, but unknown origins cannot", async () => {
  const h = harness();
  assert.equal(h.commandRegistration("header").requireAuth, false);
  assert.equal(h.commandRegistration("limits").requireAuth, true);
  const original = await h.command("header", ownerTopicCommand());
  assert.match(original.text, /W off, M on/);

  const member = await h.command("header", {
    ...ownerTopicCommand("m off", OTHER), isAuthorizedSender: false,
  });
  assert.match(member.text, /W off, M off/);
  // An ordinary participant can change the same topic again.
  assert.match((await h.command("header", {
    ...ownerTopicCommand("m on", OTHER), isAuthorizedSender: false,
  })).text, /W off, M on/);

  const anonymous = await h.command("header", {
    ...ownerTopicCommand("w on"), senderId: null, isAuthorizedSender: false,
  });
  assert.match(anonymous.text, /Use \/header from a Telegram user/);
  const forged = await h.command("header", {
    ...ownerTopicCommand("w on"), senderId: "telegram:group:-100123",
  });
  assert.match(forged.text, /Use \/header from a Telegram user/);
  const fromDirect = await h.command("header", {
    ...ownerTopicCommand("w on", OTHER),
    sessionKey: "agent:main:telegram:direct:222222222",
  });
  assert.match(fromDirect.text, /Use \/header from a Telegram user/);
  const contradictory = await h.command("header", {
    ...ownerTopicCommand("w on", OTHER), messageThreadId: 19,
  });
  assert.match(contradictory.text, /Use \/header from a Telegram user/);
  assert.match((await h.command("header", ownerTopicCommand())).text, /W off, M on/);

  await incoming(h, OWNER, "default-owner");
  const result = await h.on("reply_payload_sending", {
    channel: "telegram", kind: "final", runId: "default-owner",
    usageState: { resolvedRef: "openai/gpt-6.2-sol" },
    payload: { text: "Hello" },
  }, { channelId: "telegram", sessionKey: SESSION, runId: "default-owner" });
  assert.match(result.payload.text, /^M:gpt\*\*\u200b-6\.2-sol\*\*-\?\./);
  assert.doesNotMatch(result.payload.text, /W:/);
});

test("ordinary participant may enable W for every reply", async () => {
  const h = harness();
  const changed = await h.command("header", {
    ...ownerTopicCommand("w on", OTHER), isAuthorizedSender: false,
  });
  assert.match(changed.text, /W on, M on/);

  await incoming(h, OTHER, "member-w");
  const member = await h.on("reply_payload_sending", {
    channel: "telegram", kind: "final", runId: "member-w",
    usageState: { resolvedRef: "openai/gpt-6.2-sol" },
    payload: { text: "Member response" },
  }, { channelId: "telegram", sessionKey: SESSION, runId: "member-w" });
  assert.match(member.payload.text, /^W:/);
  assert.match(member.payload.text, /\nM:/);

  await incoming(h, OWNER, "owner-w");
  const owner = await h.on("reply_payload_sending", {
    channel: "telegram", kind: "final", runId: "owner-w",
    usageState: { resolvedRef: "openai/gpt-6.2-sol" },
    payload: { text: "Owner response" },
  }, { channelId: "telegram", sessionKey: SESSION, runId: "owner-w" });
  assert.match(owner.payload.text, /^W:/);
});

test("per-topic /header controls W and M independently, reset restores defaults", async () => {
  const h = harness();
  const topic18 = SESSION.replace(":topic:17", ":topic:18");
  assert.match((await h.command("header", ownerTopicCommand("m off"))).text, /W off, M off/);
  await incoming(h, OWNER, "disabled-owner");
  const disabled = await h.on("reply_payload_sending", {
    channel: "telegram", kind: "final", runId: "disabled-owner",
    usageState: { resolvedRef: "openai/gpt-6.2-sol" },
    payload: { text: "W:**12%**\nM:**old**\n\nReal body" },
  }, { channelId: "telegram", runId: "disabled-owner", sessionKey: SESSION });
  assert.equal(disabled.payload.text, "Real body");

  await incoming(h, OTHER, "topic18");
  const otherTopic = await h.on("reply_payload_sending", {
    channel: "telegram", kind: "final", runId: "topic18",
    usageState: { resolvedRef: "openai/gpt-6.2-sol" },
    payload: { text: "Different topic" },
  }, { channelId: "telegram", runId: "topic18", sessionKey: topic18 });
  assert.match(otherTopic.payload.text, /^M:/);

  await h.command("header", ownerTopicCommand("w on"));
  assert.match((await h.command("header", ownerTopicCommand())).text, /W on, M off/);
  await incoming(h, OWNER, "w-only");
  const wOnly = await h.on("reply_payload_sending", {
    channel: "telegram", kind: "final", runId: "w-only",
    payload: { text: "Quota only" },
  }, { channelId: "telegram", sessionKey: SESSION, runId: "w-only" });
  assert.match(wOnly.payload.text, /^W:\*\*73%\*\*/);
  assert.doesNotMatch(wOnly.payload.text, /M:/);

  await h.command("header", ownerTopicCommand("reset"));
  assert.match((await h.command("header", ownerTopicCommand())).text, /W off, M on/);
});

test("topic-off setting also suppresses message_sending headers across models", async () => {
  const h = harness();
  await h.command("header", ownerTopicCommand("off"));
  await incoming(h, OWNER, "off-run");
  const result = await h.on("message_sending", {
    metadata: { channel: "telegram" },
    content: "W:**12%**\nM:**old**\n\nJust answer",
  }, { channelId: "telegram", runId: "off-run",
       sessionKey: "agent:other-model:telegram:group:-100123:topic:17" });
  assert.equal(result.content, "Just answer");
});

test("numeric channelId target does not hide Telegram delivery", async () => {
  const h = harness();
  await incoming(h, OTHER, "numeric-channel");
  await h.on("llm_input", {provider:"openai", model:"demo-model", runId:"numeric-channel"}, {sessionKey:SESSION});
  const result = await h.on("message_sending", {
    metadata: { channel: "telegram" },
    content: "Reply for topic",
  }, {
    channelId: "-100123", runId: "numeric-channel", sessionKey: SESSION,
  });
  assert.match(result.content, /^M:/);
  assert.doesNotMatch(result.content, /^W:/);
});

test("status and reasoning payloads bypass the header hook", async () => {
  const h = harness();
  const result = await h.on("reply_payload_sending", {
    channel: "telegram",
    kind: "block",
    payload: { text: "status", isStatusNotice: true },
  }, { channelId: "telegram" });
  assert.equal(result, undefined);
});

test("report-shaped replies from unknown or other senders never bypass W privacy", async () => {
  const h = harness();
  await incoming(h, OTHER, "r-report-other");
  const report = "W:**12%** [synthetic]\nM:**—**\n\n📊 Usage data";

  const normalUnknown = await h.on("message_sending", {
    metadata: { channel: "telegram" }, content: report,
  }, { channelId: "telegram", sessionKey: SESSION });
  assert.ok(normalUnknown);
  assert.equal(normalUnknown.content, "📊 Usage data");

  const normalOther = await h.on("message_sending", {
    metadata: { channel: "telegram" }, content: report,
  }, { channelId: "telegram", runId: "r-report-other", sessionKey: SESSION });
  assert.ok(normalOther);
  assert.doesNotMatch(normalOther.content, /^W:/);

  const deliveryOther = await h.on("reply_payload_sending", {
    channel: "telegram",
    kind: "final",
    runId: "r-report-other",
    payload: { text: report },
  }, { channelId: "telegram", runId: "r-report-other", sessionKey: SESSION });
  assert.ok(deliveryOther);
  assert.equal(deliveryOther.payload.text, "📊 Usage data");
});

test("explicit authenticated owner /limits report retains its command header", async () => {
  const h = harness();
  const report = "W:**73%** [synthetic]\nM:**—**\n\n📊 Usage data";
  const directOwner = {
    channel: "telegram",
    channelId: "telegram",
    senderId: OWNER,
    from: "telegram:" + OWNER,
    sessionKey: "agent:main:telegram:direct:" + OWNER,
    messageThreadId: null,
    isAuthorizedSender: true,
  };

  const normal = await h.on("message_sending", {
    metadata: { channel: "telegram" }, content: report,
  }, directOwner);
  assert.equal(normal, undefined);

  const delivery = await h.on("reply_payload_sending", {
    channel: "telegram", kind: "final",
    payload: { text: report },
  }, directOwner);
  assert.equal(delivery, undefined);
});


test("native delivery without sender or runId shares W across agents and keeps topics isolated", async () => {
  const h = harness();
  await h.command("header", {...ownerTopicCommand("w on", OTHER), isAuthorizedSender: false});
  const event = { metadata: { channel: "telegram" }, to: "-100123", threadId: 17, content: "Answer" };
  const r = await h.on("message_sending", event, { channelId: "telegram" });
  assert.match(r.content, /^W:\*\*73%\*\*/);
  const other = await h.on("message_sending", {...event, threadId: 18}, {channelId: "telegram"});
  assert.doesNotMatch(other?.content ?? event.content, /^W:/);
  const conflict = await h.on("message_sending", {...event, threadId: 18, content: "W:old\nAnswer"}, {channelId:"telegram",sessionKey:SESSION});
  assert.equal(conflict.content, "Answer");
});
test("header command replies have no stale or unknown model on either delivery path", async () => {
  const h = harness();
  const response = await h.command("header", ownerTopicCommand("on", OTHER));
  await h.on("llm_input", {provider:"openai", model:"old-model", runId:"earlier"}, {sessionKey:SESSION});
  const ctx = {channelId:"telegram", sessionKey:SESSION};
  for (const text of [response.text, "M:**?**\n\n"+response.text, "M:**old-model**\n\n"+response.text]) {
    const native = await h.on("message_sending", {metadata:{channel:"telegram"},content:text},ctx);
    assert.equal(native?.content ?? text,response.text);
    const payload = await h.on("reply_payload_sending",{channel:"telegram",kind:"final",payload:{text}},ctx);
    assert.equal(payload?.payload.text ?? text,response.text);
  }
});
test("limits command denies all group participants including owner and non-owner direct callers", async () => {
  const h = harness();
  for (const ctx of [ownerTopicCommand("", OWNER),ownerTopicCommand("", OTHER),{channel:"telegram",senderId:OTHER,from:"telegram:"+OTHER,sessionKey:"agent:main:telegram:direct:"+OTHER,isAuthorizedSender:true}]) {
    assert.match((await h.command("limits",ctx)).text,/available only to the authorized owner/);
  }
});


function directLimits(args = "", sender = OWNER) {
  return { channel:"telegram", channelId:"telegram", senderId:sender, from:"telegram:"+sender,
    sessionKey:"agent:main:telegram:direct:"+sender, messageThreadId:null, isAuthorizedSender:true, args, accountId:"test-account" };
}

test("limits sends all three private PNGs, using configured timezone for both renderers", async () => {
  const h = harness({pluginConfig:{timeZone:"Asia/Tokyo"}, env:{OPENCLAW_USAGE_TIMEZONE:"UTC"},
    cache:{header:"W:**73%** [synthetic] ~01.01 00:00 🟢", earliestResetAt:Date.UTC(2027,0,1,0,0)}});
  assert.equal(h.commandRegistration("limits").acceptsArgs,true);
  assert.equal((await h.command("limits",directLimits())).suppressReply,true);
  assert.equal(h.sent.length,3);
  assert.ok(h.sent[0].mediaUrl.endsWith("limits-synthetic.png"));
  assert.ok(h.sent[1].mediaUrl.endsWith("limits-analytics-groups-synthetic.png"));
  assert.ok(h.sent[2].mediaUrl.endsWith("limits-analytics-topics-synthetic.png"));
  for (const item of h.sent) {
    assert.equal(item.to,OWNER);
    assert.equal(item.accountId,"test-account");
    assert.match(item.text, /~01\.01 09:00/);
    assert.doesNotMatch(item.text, /(?:^|\n)M:/);
  }
  assert.equal(h.executions.length,2);
  assert.equal(h.executions[0].at(-1),"Asia/Tokyo");
  assert.equal(h.executions[1].at(-1),"Asia/Tokyo");
});

test("limits modes select only the requested private image and users/help make no renderer calls", async () => {
  for (const [mode, suffix] of [["quota","limits-synthetic.png"],["projects","limits-analytics-groups-synthetic.png"],["topics","limits-analytics-topics-synthetic.png"]]) {
    const h = harness();
    assert.equal((await h.command("limits",directLimits(mode))).suppressReply,true);
    assert.equal(h.sent.length,1);
    assert.ok(h.sent[0].mediaUrl.endsWith(suffix));
    assert.equal(h.executions.length,1);
  }
  const h = harness();
  assert.match((await h.command("limits",directLimits("users"))).text,/Individual token attribution is unavailable/);
  assert.match((await h.command("limits",directLimits("invalid"))).text,/Usage: \/limits/);
  assert.equal(h.executions.length,0);
  assert.equal(h.sent.length,0);
});

test("every limits mode rejects non-owner and group callers before private rendering", async () => {
  const h = harness();
  for (const mode of ["","quota","projects","topics","users","text"]) {
    for (const ctx of [ownerTopicCommand(mode,OWNER),ownerTopicCommand(mode,OTHER),directLimits(mode,OTHER),{...directLimits(mode),isAuthorizedSender:false}]) {
      assert.match((await h.command("limits",ctx)).text,/available only to the authorized owner/);
    }
  }
  assert.equal(h.executions.length,0);
  assert.equal(h.sent.length,0);
});

test("quota remains delivered if analytics fails; selective media failure is reported", async () => {
  const failed = harness({failAnalytics:true});
  assert.match((await failed.command("limits",directLimits())).text,/Session analytics is unavailable/);
  assert.equal(failed.sent.length,1);
  const retry = await failed.command("limits",directLimits("topics"));
  assert.match(retry.text,/Session analytics is unavailable/);
  const partial = harness({failDelivery:"groups"});
  assert.match((await partial.command("limits",directLimits())).text,/Analytics delivery failed: Groups & Projects/);
  assert.equal(partial.sent.length,2);
  assert.ok(partial.sent[1].mediaUrl.includes("topics"));
});

test("invalid explicit zone falls back to valid environment; W reset uses epoch", async () => {
  const h = harness({pluginConfig:{timeZone:"invalid/zone"},env:{OPENCLAW_USAGE_TIMEZONE:"America/New_York"},
    cache:{header:"W:**73%** [synthetic] ~01.07 12:00 🟢",earliestResetAt:Date.UTC(2027,6,1,12,0)}});
  await h.command("header",ownerTopicCommand("w on"));
  const r = await h.on("message_sending",{metadata:{channel:"telegram"},content:"Answer"},{channelId:"telegram",sessionKey:SESSION});
  assert.match(r.content,/~01\.07 08:00/);
  await h.command("limits",directLimits("quota"));
  assert.equal(h.executions[0].at(-1),"America/New_York");
});


function windowCache(labels = ["5h", "week", "monthly"]) {
  const now = Date.now();
  const windows = labels.map(label => {
    const durationMs = label === "5h" ? 18000000 : label === "week" ? 604800000 : 2592000000;
    const usedPercent = label === "5h" ? 0 : label === "week" ? 12 : 60;
    return { label, usedPercent, remainingPercent: 100 - usedPercent,
      durationMs, resetAt: now + durationMs / 2 };
  });
  return { schemaVersion: 2, complete: labels.includes("week"),
    configuredCount: 1, availableCount: 1, errors: [], cacheGeneratedAt: now,
    subscriptions: [{profileId:"openai:example",plan:"example",windows}],
    quotaWindows: windows.map(w => ({label:w.label,comparable:true,
      remainingPercent:w.remainingPercent,earliestResetAt:w.resetAt})) };
}

test("all private reports and text carry every window, never a model placeholder", async () => {
  const h = harness({cache:windowCache(),pluginConfig:{timeZone:"UTC"}});
  await h.command("limits",directLimits());
  assert.equal(h.sent.length,3);
  const t = await h.command("limits",directLimits("text"));
  for (const body of [...h.sent.map(s=>s.text), t.text]) {
    assert.match(body,/^5h:\*\*≈100%\*\*.*\nW:\*\*88%\*\*.*\nQ\[monthly\]:\*\*40%\*\*/u);
    assert.doesNotMatch(body,/(?:^|\n)M:/u);
  }
  for (const name of ["message_sending","reply_payload_sending"]) {
    const body = h.sent[0].text;
    const ev = name === "message_sending" ? {metadata:{channel:"telegram"},content:body} :
      {channel:"telegram",kind:"final",payload:{text:body}};
    assert.equal(await h.on(name,ev,directLimits()),undefined);
  }
});

test("short-only subscription does not invent a weekly quota", async () => {
  const h = harness({cache:windowCache(["5h"])});
  await h.command("limits",directLimits("quota"));
  assert.match(h.sent[0].text,/^5h:\*\*≈100%\*\*/u);
  assert.doesNotMatch(h.sent[0].text,/(?:^|\n)(?:W|M):/u);
});

test("stale or incomparable windows never expose aggregate percentages", async () => {
  const stale = windowCache();
  stale.cacheGeneratedAt -= 660000;
  const h = harness({cache:stale});
  await h.command("limits",directLimits("quota"));
  assert.match(h.sent[0].text,/^5h:\*\*\?%\*\*.*\nW:\*\*\?%\*\*.*\nQ\[monthly\]:\*\*\?%\*\*/u);
  const mixed = windowCache();
  mixed.quotaWindows[0].comparable = false;
  const h2 = harness({cache:mixed});
  await h2.command("limits",directLimits("quota"));
  assert.match(h2.sent[0].text,/^5h:\*\*\?%\*\*.*\nW:\*\*88%\*\*/u);
});

test("topic W toggles all quota lines; both hooks replace old multi-window headers", async () => {
  const h = harness({cache:windowCache()});
  await h.command("header",ownerTopicCommand("w on",OTHER));
  const ctx = {channelId:"telegram",sessionKey:SESSION,runId:"multi"};
  const old = "5h:**22%**\nW:**11%**\nQ[monthly]:**12%**\nM:**openai/demo-model**\n\nAnswer";
  const native = await h.on("message_sending",{metadata:{channel:"telegram"},content:old},ctx);
  assert.match(native.content,/^5h:\*\*≈100%\*\*.*\nW:\*\*88%\*\*.*\nQ\[monthly\]:\*\*40%\*\*.*\n\nAnswer$/u);
  const payload = await h.on("reply_payload_sending",{channel:"telegram",kind:"final",
    runId:"multi",usageState:{resolvedRef:"openai/demo-model"},payload:{text:old}},ctx);
  assert.match(payload.payload.text,/^5h:.*\nW:.*\nQ\[monthly\]:.*\n\nM:.*\n\nAnswer$/u);
  await h.command("header",ownerTopicCommand("w off"));
  const off = await h.on("message_sending",{metadata:{channel:"telegram"},content:old},ctx);
  // W is disabled, but M remains enabled and this exact run has observed model metadata.
  assert.match(off.content,/^M:\*\*demo-model\*\*-\?\. \*\*Upd\*\* .*?\n\nAnswer$/u);
  assert.doesNotMatch(off.content,/^5h:/u);
});

test("spoofed multi-window report cannot bypass a disabled group quota", async () => {
  const h = harness({cache:windowCache()});
  const text = "5h:**90%**\nW:**80%**\nQ[monthly]:**70%**\n\n📊 Spoof";
  for (const senderId of [OWNER,OTHER]) {
    const ctx = {...ownerTopicCommand("",senderId),channelId:"telegram"};
    const r = await h.on("message_sending",{metadata:{channel:"telegram"},content:text},ctx);
    assert.equal(r.content,"📊 Spoof");
    const p = await h.on("reply_payload_sending",{channel:"telegram",kind:"final",payload:{text}},ctx);
    assert.equal(p.payload.text,"📊 Spoof");
  }
});

test("ordinary replies without model evidence do not fabricate M", async () => {
  const h = harness({cache:windowCache()});
  const ctx = {channelId:"telegram",sessionKey:SESSION};
  const ev = {metadata:{channel:"telegram"},content:"Answer"};
  assert.equal(await h.on("message_sending",ev,ctx),undefined);
  await h.command("header",ownerTopicCommand("w on"));
  const r = await h.on("message_sending",ev,ctx);
  assert.match(r.content,/^5h:/u);
  assert.doesNotMatch(r.content,/(?:^|\n)M:/u);
});


test("failed quota PNG render or delivery retains all private window lines without M", async () => {
  for (const options of [{failQuota:true},{failDelivery:"limits-synthetic"}]) {
    const h = harness({...options,cache:windowCache()});
    const ctx = directLimits("quota");
    await h.on("llm_input",{provider:"openai",model:"old-model",runId:"previous"},
      {sessionKey:ctx.sessionKey});
    const r = await h.command("limits",ctx);
    assert.match(r.text,/^5h:.*\nW:.*\nQ\[monthly\]:.*\n\n📊/u);
    assert.match(r.text,/⚠️/u);
    assert.doesNotMatch(r.text,/(?:^|\n)M:/u);
    assert.equal(await h.on("message_sending",{metadata:{channel:"telegram"},content:r.text},ctx),undefined);
    assert.equal(await h.on("reply_payload_sending",{channel:"telegram",kind:"final",payload:{text:r.text}},ctx),undefined);
  }
});


test("observed effort survives native Telegram formatting and never carries to a different run", async () => {
  const h = harness({cache:windowCache()});
  await h.command("header",ownerTopicCommand("w on"));
  const ctx = {channelId:"telegram",sessionKey:SESSION,runId:"effort-run"};
  const event = {channel:"telegram",kind:"final",runId:"effort-run",usageState:{
    resolvedRef:"openai/gpt-6.2-astra",reasoningEffort:"max"},payload:{text:"Answer"}};
  const first = await h.on("reply_payload_sending",event,ctx);
  assert.match(first.payload.text,/^5h:.*\nW:.*\nQ\[monthly\]:.*\n\nM:gpt\*\*\u200b-6\.2-astra\*\*-Max\. \*\*Upd\*\* \d{2}\.\d{2} \d{2}:\d{2}\n\nAnswer$/u);
  const transformed = first.payload.text.replace(/\*\*/gu,"") + "\nFooter";
  const native = await h.on("message_sending",{metadata:{channel:"telegram"},content:transformed},
    {channelId:"telegram",sessionKey:SESSION});
  assert.match(native.content,/M:gpt\*\*\u200b-6\.2-astra\*\*-Max\. \*\*Upd\*\*/u);
  assert.match(native.content,/\n\nAnswer\nFooter$/u);
  const different = await h.on("reply_payload_sending",{...event,runId:"other",usageState:{
    resolvedRef:"openai/gpt-6.2-astra"}},{...ctx,runId:"other"});
  assert.match(different.payload.text,/M:gpt\*\*\u200b-6\.2-astra\*\*-\?\./u);
});

test("reasoning effort from llm_output is correlated by run and actual model, invalid values stay unknown", async () => {
  const h = harness();
  const ctx = {channelId:"telegram",sessionKey:SESSION,runId:"confirmed"};
  await h.on("llm_output",{runId:"confirmed",provider:"openai",model:"gpt-6.2-sol",reasoningEffort:"medium"},ctx);
  const native = await h.on("message_sending",{metadata:{channel:"telegram"},content:"Answer"},ctx);
  assert.match(native.content,/^M:gpt\*\*\u200b-6\.2-sol\*\*-Medium\. \*\*Upd\*\*/u);
  const event = {channel:"telegram",kind:"final",runId:"confirmed",usageState:{
    resolvedRef:"openai/gpt-6.2-astra",reasoningEffort:"invented"},payload:{text:"Answer"}};
  const result = await h.on("reply_payload_sending",event,ctx);
  assert.match(result.payload.text,/^M:gpt\*\*\u200b-6\.2-astra\*\*-\?\./u);
});

test("private text report survives delivery with missing sender metadata only to exact owner", async () => {
  const h = harness({cache:windowCache()});
  const result = await h.command("limits",directLimits("text"));
  const event = {metadata:{channel:"telegram"},content:result.text,to:OWNER};
  const ctx = {channelId:"telegram",sessionKey:"agent:main:telegram:direct:"+OWNER};
  assert.equal(await h.on("message_sending",event,ctx),undefined);
  assert.equal(await h.on("reply_payload_sending",{channel:"telegram",kind:"final",payload:{text:result.text}},ctx),undefined);
  const other = await h.on("message_sending",{...event,to:OTHER},{channelId:"telegram",sessionKey:"agent:main:telegram:direct:"+OTHER});
  assert.doesNotMatch(other.content,/^5h:/u);
  const conflict = await h.on("message_sending",{...event,to:"-100123"},ctx);
  assert.doesNotMatch(conflict.content,/^5h:/u);
});


test("embedded local model call metadata survives group dispatch without llm hooks or usageState", async () => {
  const h = harness();
  await h.command("header",ownerTopicCommand("w on"));
  const ctx = {channelId:"telegram",sessionKey:SESSION,runId:"local-run"};
  const modelCall = {runId:"local-run",sessionKey:SESSION,callId:"call-1",provider:"local-provider",model:"local-27b"};
  await h.on("model_call_started",modelCall,{});
  await h.on("model_call_ended",{...modelCall,outcome:"completed"},{});
  const first = await h.on("reply_payload_sending",{channel:"telegram",kind:"final",runId:"local-run",sessionKey:SESSION,payload:{text:"Answer"}},{channelId:"telegram"});
  assert.match(first.payload.text,/^M:\*\*local-provider\/local-27b\*\*-\?\.\n\nAnswer$/u);
  const handedOff = await h.on("message_sending",{to:"-100123",threadId:17,content:first.payload.text.replace(/\*\*/gu,"")},{channelId:"telegram",conversationId:"-100123"});
  assert.equal(handedOff.content,first.payload.text);
  const native = await h.on("message_sending",{to:"-100123",threadId:17,content:"Answer"},ctx);
  assert.match(native.content,/^M:\*\*local-provider\/local-27b\*\*-\?\.\n\nAnswer$/u);
  assert.doesNotMatch(native.content,/Upd/u);
  const nativeNoRun = await h.on("message_sending",{to:"-100123",threadId:17,content:"Answer"},{channelId:"telegram",conversationId:"-100123"});
  assert.match(nativeNoRun.content,/M:\*\*local-provider\/local-27b\*\*-\?\./u);
  const other = await h.on("message_sending",{content:"Answer",to:"-100123",threadId:18},{channelId:"telegram",runId:"local-run",sessionKey:SESSION.replace(/17$/u,"18")});
  assert.equal(other,undefined);
});

test("model fallback overwrites failed attempt, ignores late old call and keeps exact run identity",async()=>{
  const h=harness();
  const ctx={channelId:"telegram",sessionKey:SESSION,runId:"fallback-run"};
  const old={sessionKey:SESSION,runId:"fallback-run",callId:"old",provider:"openai",model:"gpt-6.2-sol"};
  const next={...old,callId:"new",provider:"local",model:"qwen"};
  await h.on("model_call_started",old,{});
  await h.on("model_call_ended",{...old,outcome:"error"},{});
  assert.equal(await h.on("message_sending",{content:"Answer"},ctx),undefined);
  await h.on("model_call_started",next,{});
  await h.on("model_call_ended",{...old,outcome:"completed"},{});
  await h.on("model_call_ended",{...next,outcome:"completed"},{});
  const r=await h.on("message_sending",{content:"Answer"},ctx);
  assert.match(r.content,/^M:\*\*local\/qwen\*\*-\?\./u);
  assert.equal(await h.on("message_sending",{content:"Answer"},{...ctx,runId:"unobserved"}),undefined);
});

test("resolved reasoning survives repeated delivery hooks without relying on a configured session effort",async()=>{
  const h=harness();
  const ctx={channelId:"telegram",sessionKey:SESSION,runId:"repeat"};
  const e={channel:"telegram",kind:"final",runId:"repeat",sessionKey:SESSION,usageState:{resolvedRef:"openai/gpt-6.2-sol",reasoningEffort:"high"},payload:{text:"Answer"}};
  const r=await h.on("reply_payload_sending",e,ctx);
  const transformed=r.payload.text.replace(/\*\*/gu,"");
  for(let i=0;i<2;i++){
    const native=await h.on("message_sending",{content:transformed},{channelId:"telegram",sessionKey:SESSION});
    assert.match(native.content,/^M:gpt\*\*\u200b-6\.2-sol\*\*-High\./u);
  }
  const routed=await h.on("message_sending",{content:transformed,to:"-100123",threadId:17},{channelId:"telegram",conversationId:"-100123"});
  assert.match(routed.content,/^M:gpt\*\*\u200b-6\.2-sol\*\*-High\./u);
  const exact=await h.on("message_sending",{content:"Answer"},ctx);
  assert.match(exact.content,/^M:gpt\*\*\u200b-6\.2-sol\*\*-High\./u);
  const next={runId:"next",provider:"openai",model:"gpt-6.2-sol",sessionKey:SESSION,callId:"new-call"};
  await h.on("model_call_started",next,{});
  const fresh=await h.on("message_sending",{content:transformed},{channelId:"telegram",sessionKey:SESSION});
  assert.match(fresh.content,/^M:gpt\*\*\u200b-6\.2-sol\*\*-\?\./u);
});

test("skill learning notifications bypass both header hooks even with topic W enabled",async()=>{
  const h=harness();
  await h.command("header",ownerTopicCommand("w on"));
  const ctx={channelId:"telegram",sessionKey:SESSION};
  const notice='💾 Learned: updated \x60example-skill\x60 (updated guidance). Say "undo" to revert this skill change.';
  const old="W:**73%**\n\n"+notice;
  for(const content of [notice,old]){
    const native=await h.on("message_sending",{content},ctx);
    assert.equal(native?.content??content,notice);
    const payload=await h.on("reply_payload_sending",{channel:"telegram",kind:"final",payload:{text:content}},ctx);
    assert.equal(payload?.payload.text??content,notice);
  }
});


test("owner direct OpenAI reply includes quota and confirmed effort through session-only delivery",async()=>{
  const h=harness({cache:windowCache()});
  const sessionKey="agent:main:telegram:direct:"+OWNER;
  const ctx={channelId:"telegram",sessionKey,runId:"direct-run"};
  const modelCall={runId:"direct-run",sessionKey,provider:"openai",model:"gpt-6.2-sol",callId:"call"};
  await h.on("model_call_started",modelCall,{});
  await h.on("llm_output",{...modelCall,reasoningEffort:"medium"},ctx);
  // A later output hook without reasoning data must not erase the observation.
  await h.on("llm_output",modelCall,ctx);
  const event={content:"Answer",to:OWNER};
  const native=await h.on("message_sending",event,{channelId:"telegram",sessionKey});
  assert.match(native.content,/^5h:.*\nW:.*\nQ\[monthly\]:.*\n\nM:gpt\*\*\u200b-6\.2-sol\*\*-Medium\./u);
  const route=await h.on("message_sending",event,{channelId:"telegram",conversationId:OWNER});
  assert.match(route.content,/^5h:.*\nW:.*\nQ\[monthly\]:.*\n\nM:gpt\*\*\u200b-6\.2-sol\*\*-Medium\./u);
  const first=await h.on("reply_payload_sending",{channel:"telegram",kind:"final",sessionKey,runId:"direct-run",usageState:{resolvedRef:"openai/gpt-6.2-sol",reasoningEffort:"medium"},payload:{text:"Answer"}},ctx);
  assert.match(first.payload.text,/^5h:.*\nW:.*\nQ\[monthly\]:.*\n\nM:gpt\*\*\u200b-6\.2-sol\*\*-Medium\./u);
  // A new call must not inherit the previous call's reasoning level.
  await h.on("model_call_started",{...modelCall,runId:"next-direct",callId:"next-call"},{});
  const next=await h.on("message_sending",event,{channelId:"telegram",sessionKey});
  assert.match(next.content,/M:gpt\*\*\u200b-6\.2-sol\*\*-\?\./u);
});

test("non-owner or conflicting direct destination never inherits owner quotas",async()=>{
  const h=harness({cache:windowCache()});
  const sessionKey="agent:main:telegram:direct:"+OTHER;
  const ctx={channelId:"telegram",sessionKey,runId:"other-direct"};
  await h.on("llm_output",{runId:"other-direct",provider:"openai",model:"gpt-6.2-sol",reasoningEffort:"medium"},ctx);
  const event={content:"Answer",to:OTHER};
  const other=await h.on("message_sending",event,ctx);
  assert.match(other.content,/^M:/u);
  assert.doesNotMatch(other.content,/^5h:/u);
  const conflicting=await h.on("message_sending",event,{channelId:"telegram",sessionKey:"agent:main:telegram:direct:"+OWNER});
  assert.doesNotMatch(conflicting?.content??event.content,/^5h:/u);
});

test("known non-OpenAI route suppresses quota even when W is on, OpenAI fallback restores it",async()=>{
  const h=harness({cache:windowCache()});
  await h.command("header",ownerTopicCommand("w on"));
  const ctx={channelId:"telegram",sessionKey:SESSION};
  const event={channel:"telegram",kind:"final",sessionKey:SESSION,payload:{text:"Answer"}};
  const local=await h.on("reply_payload_sending",{...event,runId:"local",usageState:{resolvedRef:"local/qwen"}},{...ctx,runId:"local"});
  assert.match(local.payload.text,/^M:\*\*local\/qwen\*\*/u);
  const native=await h.on("message_sending",{content:local.payload.text},ctx);
  assert.doesNotMatch(native?.content??local.payload.text,/^5h:/u);
  const cloud=await h.on("reply_payload_sending",{...event,runId:"cloud",usageState:{resolvedRef:"openai/gpt-6.2-sol",reasoningEffort:"medium"}},{...ctx,runId:"cloud"});
  assert.match(cloud.payload.text,/^5h:.*\nW:.*\nQ\[monthly\]:.*\n\nM:gpt/u);
  const direct="agent:main:telegram:direct:"+OWNER;
  const localDirect=await h.on("reply_payload_sending",{...event,sessionKey:direct,runId:"direct-local",usageState:{resolvedRef:"local/qwen"}},{channelId:"telegram",sessionKey:direct,runId:"direct-local"});
  assert.match(localDirect.payload.text,/^M:\*\*local\/qwen\*\*/u);
});


test("Codex turn_starting provides the submitted effort before native direct delivery",async()=>{
  const h=harness({cache:windowCache()});
  const sessionKey="agent:main:telegram:direct:"+OWNER;
  const runId="codex-direct";
  const ctx={channelId:"telegram",sessionKey};
  const identity={runId,provider:"openai",model:"gpt-6.2-sol"};
  await h.on("llm_input",identity,ctx);
  const event={stream:"codex_app_server.lifecycle",runId,sessionKey,ts:Date.now(),
    data:{phase:"turn_starting",model:identity.model,effort:"medium",collaborationEffort:"medium"}};
  await h.agentEvent(event);
  const native=await h.on("message_sending",{to:OWNER,content:"Answer"},ctx);
  assert.match(native.content,/^5h:.*\nW:.*\nQ\[monthly\]:.*\n\nM:gpt\*\*\u200b-6\.2-sol\*\*-Medium\./u);
  // R5's observed live order: output arrives after the message and has no effort.
  await h.on("llm_output",identity,ctx);
  const late=await h.on("message_sending",{to:OWNER,content:"Answer"},ctx);
  assert.match(late.content,/-Medium\./u);
});

test("Codex effort event requires matching run, session, model and consistent submitted effort",async()=>{
  const h=harness();
  const sessionKey="agent:main:telegram:direct:"+OWNER;
  const ctx={channelId:"telegram",sessionKey};
  const identity={runId:"codex-check",provider:"openai",model:"gpt-6.2-sol"};
  await h.on("llm_input",identity,ctx);
  const valid={stream:"codex_app_server.lifecycle",runId:identity.runId,sessionKey,ts:Date.now(),
    data:{phase:"turn_starting",model:identity.model,effort:"high",collaborationEffort:"high"}};
  for(const event of [
    {...valid,runId:"unobserved"},
    {...valid,sessionKey:SESSION},
    {...valid,sessionKey:""},
    {...valid,ts:undefined},
    {...valid,ts:Date.now()-10000},
    {...valid,data:{...valid.data,model:"gpt-6.2-astra"}},
    {...valid,data:{...valid.data,collaborationEffort:"low"}},
    {...valid,data:{...valid.data,phase:"turn_finished"}},
    {...valid,data:{...valid.data,effort:null,collaborationEffort:null}},
    {...valid,data:{...valid.data,effort:"invented",collaborationEffort:"invented"}}
  ]){
    await h.agentEvent(event);
    const r=await h.on("message_sending",{to:OWNER,content:"Answer"},ctx);
    assert.match(r.content,/-\?\./u);
  }
  await h.agentEvent({...valid,ts:Date.now(),data:{...valid.data,effort:"none",collaborationEffort:"none"}});
  const off=await h.on("message_sending",{to:OWNER,content:"Answer"},ctx);
  assert.match(off.content,/-Off\./u);
  await h.on("llm_input",{...identity,runId:"next-codex"},ctx);
  await h.agentEvent(valid);
  const next=await h.on("message_sending",{to:OWNER,content:"Answer"},ctx);
  assert.match(next.content,/-\?\./u);
});

test("Codex lifecycle effort cannot attach to a local model and absent subscription API is safe",async()=>{
  for(const noAgentEvents of [false,true]){
    const h=harness({noAgentEvents});
    const ctx={channelId:"telegram",sessionKey:SESSION};
    const identity={runId:"local-run",provider:"local",model:"qwen"};
    await h.on("llm_input",identity,ctx);
    await h.agentEvent({stream:"codex_app_server.lifecycle",runId:identity.runId,sessionKey:SESSION,ts:Date.now(),
      data:{phase:"turn_starting",model:"qwen",effort:"high"}});
    const r=await h.on("message_sending",{content:"Answer"},ctx);
    assert.match(r.content,/^M:\*\*local\/qwen\*\*-\?\.\n\nAnswer$/u);
  }
});


test("observed native Codex sequence accepts missing sessionKey only through the exact known run",async()=>{
  const h=harness({cache:windowCache()});
  const sessionKey="agent:main:telegram:direct:"+OWNER;
  const ctx={channelId:"telegram",sessionKey};
  const identity={runId:"direct-native-run",provider:"openai",model:"gpt-6.1-sol"};
  await h.on("llm_input",identity,ctx);
  const event={stream:"codex_app_server.lifecycle",runId:identity.runId,ts:Date.now(),
    data:{phase:"turn_starting",model:identity.model,effort:"medium",collaborationEffort:"medium"}};
  await h.agentEvent(event);
  const native=await h.on("message_sending",{to:OWNER,content:"Answer"},ctx);
  assert.match(native.content,/^5h:.*\nW:.*\nQ\[monthly\]:.*\n\nM:gpt\*\*\u200b-6\.1-sol\*\*-Medium\./u);
  await h.on("llm_output",identity,ctx);
  // A later lifecycle event cannot replace completed turn effort.
  await h.agentEvent({...event,ts:Date.now(),data:{...event.data,effort:"high",collaborationEffort:"high"}});
  const late=await h.on("message_sending",{to:OWNER,content:"Answer"},ctx);
  assert.match(late.content,/-Medium\./u);
  // A different session or run must never inherit the recovered effort.
  await h.on("llm_input",{...identity,runId:"different-session"},{channelId:"telegram",sessionKey:SESSION});
  const other=await h.on("message_sending",{content:"Answer"},{channelId:"telegram",sessionKey:SESSION});
  assert.match(other.content,/-\?\./u);
});

test("session-less Codex event cannot supply effort when its run has no prior canonical session",async()=>{
  const h=harness();
  const identity={runId:"no-session",provider:"openai",model:"gpt-6.1-sol"};
  await h.on("llm_input",identity,{});
  await h.agentEvent({stream:"codex_app_server.lifecycle",runId:identity.runId,ts:Date.now(),
    data:{phase:"turn_starting",model:identity.model,effort:"medium",collaborationEffort:"medium"}});
  const ctx={channelId:"telegram",sessionKey:"agent:main:telegram:direct:"+OWNER,runId:identity.runId};
  const r=await h.on("message_sending",{to:OWNER,content:"Answer"},ctx);
  assert.match(r.content,/-\?\./u);
});
