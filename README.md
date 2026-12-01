# OpenClaw Telegram Response Header

Control Telegram reply headers by topic: show the observed model and optional OpenAI quota, with a private `/limits` report. The topic default is **M on, W off**; the configured owner's direct chat shows both.

[![CI](https://github.com/igorrusakovich01-stack/openclaw-telegram-response-header/actions/workflows/ci.yml/badge.svg)](https://github.com/igorrusakovich01-stack/openclaw-telegram-response-header/actions/workflows/ci.yml)
![License](https://img.shields.io/badge/license-MIT-blue)
![Platform](https://img.shields.io/badge/installer-Linux%20%2B%20systemd-informational)

## Previews

**Telegram response header**

![Annotated Telegram header showing quota, progress bar, reset time, usage pace, model, and legacy update marker](docs/images/telegram-header-annotated.svg)

> Synthetic preview with W explicitly enabled. The model update timestamp is supported; the default is W off.

**Private `/limits` report**

![Illustrative /limits infographic with two invented subscriptions](docs/images/limits-report-demo.svg)

> These are **illustrative demo previews made with synthetic usage data**. They are not captures of real user accounts or chats. Actual PNG reports are generated locally from the OpenClaw usage cache.

## Features

- **W setting:** optional cached OpenAI quota windows (5h, W for weekly, Q[label] for other windows), visible to every participant on ordinary replies when enabled in that topic (off by default). Known non-OpenAI model replies omit OpenAI quota regardless of the W setting.
- **M:** observed model and reasoning effort, with `?` for an unreported effort. OpenAI model identifiers omit the provider prefix for display only; `Upd` is the observation timestamp and is omitted for known non-OpenAI providers. No M line is added to model-free commands.
- **`/limits`:** owner-only private Telegram command for three PNG reports: subscription quota, groups/projects, and topics/trends. Quota has a text fallback. It does not invoke an LLM.
- **Multiple OpenAI OAuth profiles and quota windows:** preserves all windows returned by the provider (including five-hour and weekly windows), shows each account separately, and combines matching windows only when the data is comparable. The W setting controls the entire quota block; the W label itself still means weekly.
- **Background updates:** Linux systemd user timer refreshes the local cache approximately every five minutes; cache is valid for up to ten minutes.
- **No alerts or unsolicited notifications.** The plugin adds information to existing bot responses.

### Response format

Default for a recognized Telegram topic (W off, M on):

```text
M:gpt**​-6.2-sol**-?. **Upd** 20.11 12:27

Your bot's normal response...
```

The model name, version, and timestamp above are synthetic examples.
In a topic with W enabled, every participant can see the aggregate quota on ordinary OpenAI replies; known unrelated providers omit it. **Any participant can enable W**, including in existing topics with saved W-on settings. Do not install this version in groups where aggregate quota must remain private. When both lines are off, no header is added. `/header` command responses and private `/limits` reports carry no model header. Unobserved model names are not invented.
If topic routing is ambiguous, both lines are suppressed rather than
incorrectly applying another topic's settings. Explicitly identified
direct-message sessions use M only, except the verified owner's private chat, which shows both the OpenAI quota block and M on ordinary OpenAI replies.

### Per-topic slash commands

Run these **inside the Telegram forum topic you want to configure**.
Anyone who can send a message in the Telegram forum topic can change its W/M settings:

| Command | Effect in the current topic |
| --- | --- |
| `/header` or `/header status` | Show W/M settings |
| `/header w on`, `/header w off` | Toggle all quota lines |
| `/header m on`, `/header m off` | Toggle the model line |
| `/header on`, `/header off` | Enable or disable both lines |
| `/header reset` | Restore the default: W off, M on |

These settings are keyed by Telegram group and topic, **not by agent or
model**, so they survive model changes and Gateway restarts. They are stored
privately at `~/.openclaw/telegram-response-header-topics.json` (mode 0600);
no settings, group IDs, or user IDs are committed to this repository.
The command requires a Telegram sender ID and an exact forum-topic route, but does not require OpenClaw owner authorization. Any topic participant can overwrite another participant's choices; the last valid change wins. Commands do not call an LLM. The owner-only `/limits` report is separate
and remains available in the owner's private chat.

### Private usage reports

- `/limits` sends all three images; `/limits quota` sends the subscription report only.
- `/limits projects` and `/limits topics` send their individual charts.
- `/limits text` displays all reported windows and comparable per-window means, including when the quota PNG is capped at eight window cards. Unknown duration or missing values are not guessed.
- `/limits users` explains why shared topic histories cannot provide exact per-author attribution.

Analytics uses read-only `sessions.usage` for all agents, with two bounded requests (today and retained history since 2020). Rankings cover Telegram forum groups/topics; aggregate totals and daily trends include all sessions. The API limit is 1,000 session rows; capped or incomplete data is marked. These token counts are not OAuth quota or monetary costs. Analytics availability depends on the Gateway RPC and its usage cache.

## Requirements

- A working OpenClaw Gateway with Telegram enabled.
- **OpenClaw 2026.10.4 or newer**, subject to the compatibility limitations below.
- Linux with a user-level **systemd** instance for the installer and cache timer.
- Python 3, Node.js and the OpenClaw CLI accessible to the user running the Gateway.
- Pillow and a TrueType font for PNG reports (for Debian/Ubuntu: `sudo apt install python3-pil fonts-dejavu-core`).
- An authorized OpenAI OAuth profile; `codex.accountUsage` must be available to display a verified quota.

The plugin does not create or store OAuth tokens. Other LLM providers may appear as the observed **M** model, but **W** measures only supported OpenAI subscriptions.

## Install

On the same Linux account that runs your OpenClaw Gateway:

```bash
git clone https://github.com/igorrusakovich01-stack/openclaw-telegram-response-header.git
cd openclaw-telegram-response-header
bash ./install.sh --agent main
```

Change `main` to your quota-bearing agent. The installer detects the OS time zone; use `--timezone` with an IANA name to override the collector. The installer copies the plugin and helper scripts, enables the systemd user timer, and refreshes the quota cache. It **does not automatically restart** the Gateway or overwrite OAuth credentials. It keeps a backup of an existing installed plugin directory.

Then set the private `/limits` owner (replace the example numeric ID):

```bash
openclaw config set plugins.entries.telegram-response-header.config.ownerTelegramId '"123456789"' --strict-json
```

For reliable observed model labels on native Telegram delivery routes, you may grant this plugin access to LLM lifecycle hooks:

```bash
openclaw config set plugins.entries.telegram-response-header.hooks.allowConversationAccess true --strict-json
```

**Security note:** enabling `allowConversationAccess` grants the plugin the ability to receive conversation-bearing lifecycle events. This implementation uses only session and model metadata, but you should review the source before granting that permission. Without it, the model line may be omitted if no model is observed.

Optional settings (replace the example zone as needed; omit it to use the OS zone):

```bash
openclaw config set plugins.entries.telegram-response-header.config.reportTitle '"OpenAI Usage Limits"' --strict-json
openclaw config set plugins.entries.telegram-response-header.config.timeZone '"America/New_York"' --strict-json
```

Apply the configuration and verify:

```bash
openclaw plugins reload telegram-response-header
openclaw gateway status --deep
systemctl --user status codex-usage-cache.timer --no-pager
```

If `reload` fails due to a stale or invalid plugin configuration, **do not run a repair command blindly**. Check `openclaw plugins doctor`, examine the exact error, and follow the version-specific instructions.

Send a message in a topic to see M by default. Use `/header` in that topic to change W/M visibility, or `/limits` in the owner's private chat to request three PNG reports.

See [Configuration](docs/configuration.md) and [Security and privacy](SECURITY.md).

## How it works

1. `tools/codex-usage-header` discovers the selected agent's OpenAI OAuth profile identifiers.
2. It requests each profile's `codex.accountUsage` data through the local Gateway and retains every reported quota window, preserving legacy weekly fields for W.
3. `tools/codex-usage-cache-update` atomically writes the usage JSON cache with restricted filesystem permissions.
4. A systemd user timer refreshes the cache every five minutes.
5. The plugin applies independently configurable W/M lines for the verified Telegram topic. All quota lines follow the shared W topic setting, independently of sender identity, and are omitted for known unrelated providers. The verified owner's direct chat enables both blocks. M follows the topic setting and observed model metadata.
6. The owner-only `/limits` command renders quota and aggregate session analytics locally using Python/Pillow. A quota rendering failure falls back to text; an analytics failure is reported without claiming success.

No external metrics server, third-party telemetry, or LLM call is required for generating the usage header and `/limits` image.

## Compatibility and future OpenClaw releases

The underlying behavior was verified on **OpenClaw 2026.10.4** with the original private deployment. This public English-only distribution has separate source/renderer checks, but it is **not a guarantee of end-to-end compatibility with every later version**.

We intend to support future stable OpenClaw releases **on a best-effort basis**. A scheduled GitHub Actions job probes the latest published OpenClaw installation and plugin inspection; failures indicate a need for investigation, not automatic repairs or guaranteed compatibility.

- Supported install target: Linux/systemd user service.
- macOS and Windows installer support: not yet implemented or tested.
- Model events and Telegram send paths can change between OpenClaw versions.
- If the source cannot verify quota or model, the plugin displays an unknown value rather than fabricating data.

See [Compatibility](docs/compatibility.md) for limitations.

## Development

```bash
bash scripts/check.sh
```

The checks validate script syntax, plugin hook contracts, an English-only source tree and a synthetic-data PNG smoke test. The CI workflow also attempts to load the plugin against the latest OpenClaw version.

Contributions are welcome: [Contribution guide](CONTRIBUTING.md). For sensitive issues, see [Security reporting](SECURITY.md).

## Uninstall

```bash
bash ./uninstall.sh
```

The script disables the plugin and removes its managed systemd user timer/service. It intentionally keeps credentials, OAuth profiles, cache, and workspace files.

## License

[MIT](LICENSE).
