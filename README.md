<div align="center">

<img src="docs/assets/logo.svg" width="96" alt="Circle" />

# Circle

### Install. Scan. Talk.

**A private agent, without the hassle.**

Circle installs on your computer in one click and gets things done for you: searching the web, keeping your schedule, reading papers.<br />
Scan a QR code and it's on your phone too. No account, and messages between your devices are end-to-end encrypted.

[![build-agent](https://github.com/circulus-labs/circle-agent/actions/workflows/build-agent.yml/badge.svg?branch=dev)](https://github.com/circulus-labs/circle-agent/actions/workflows/build-agent.yml)
![platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey)
![e2e](https://img.shields.io/badge/devices-end--to--end%20encrypted-black)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![release](https://img.shields.io/github/v/release/circulus-labs/circle-agent?include_prereleases)](https://github.com/circulus-labs/circle-agent/releases)

[Website](https://circulus.top) · [Download](https://github.com/circulus-labs/circle-agent/releases) · [Web app](https://circulus.top/client/) · [Quick start](#quick-start) · [Developer guide](docs/development.md)

**English** · [简体中文](README_CN.md)

</div>

<p align="center"><img src="docs/assets/screenshot.png" width="880" alt="Circle on the Mac: scheduled tasks run in the background and report back in the conversation" /></p>

## Why Circle

Most AI assistants make you choose: **easy** (a cloud service that keeps your chats and logins on someone else's server) or **private** (a self-hosted framework you assemble with Docker, port forwarding and config files). Circle aims for both.

- **Ready in one click.** One installer for the agent and the app. No Docker, no terminal, no account. Add your phone by scanning a QR code.
- **Your data stays home.** The agent runs on your own computer, so your conversations, files and passwords are stored there. Phones and browsers reach it through a relay that only forwards end-to-end encrypted traffic, and your computer never opens an inbound port.
- **Safe by default.** The agent is confined to its own folder and asks before touching anything outside it. Website passwords are stored encrypted and filled in by the browser; the model never sees them.

|  | Cloud assistant | Self-hosted agent framework | **Circle** |
|---|---|---|---|
| Setup | Sign up | Docker, config files, open a port or set up a tunnel | **Install an app** |
| Where your chats and files live | Provider's servers | Your machine | **Your machine** |
| Use it from your phone | Yes | Only if you expose it | **Yes, by QR code** |
| Who can read the traffic | The provider | Depends on your setup | **Only your devices** |
| Account required | Yes | No | **No** |

## Features

- 💬 **One conversation that keeps going.** No "new chat". The agent remembers what you've talked about.
- 🕐 **Works in the background.** Browses, watches your calendar, sorts your reading list; results land back in the conversation while you keep chatting.
- 🃏 **Asks you with cards.** Confirmations, choices, sign-ins and forms appear as cards you can answer on whichever device is in your hand.
- 🧩 **Panels and plugins.** Reminders, a paper library, and a live view of the agent's browser sit beside the chat. Plugins can add more.
- 🔐 **Passwords the model never sees.** Site logins are bound to their website and stored encrypted; the model only gets a handle.
- 🤖 **Any model, even a local one.** 17 built-in providers (OpenAI, Anthropic, Gemini, DeepSeek…) or any OpenAI-compatible endpoint (Ollama, vLLM, LM Studio). With a local model, nothing about your conversations leaves your machine.
- 📱 **Every device.** Mac desktop app, iOS app and a web app that runs in any browser.

## How it works

```
 Phone / browser / desktop app ──end-to-end encrypted──▶ Relay (circulus.top) ──▶ Circle Agent on your computer
                                                         sees only ciphertext       ├─ conversation server
                                                         no account needed          ├─ agent runtime + tools
                                                                                    └─ browser + password vault
```

- **Identity without accounts.** The agent generates its own key pair and proves itself to the relay with it. Devices remember the agent's fingerprint when they pair, so nobody in the middle can impersonate it.
- **Encrypted end to end.** Devices and the agent talk over a Noise IK channel. Pairing codes are one-time and expire in minutes.
- **Outbound only.** The agent dials out to the relay. Nothing on your computer listens on the internet.
- **Sandboxed.** On macOS the agent runs under a Seatbelt profile that only lets it write to `~/.circle/workspace`; on Linux it runs in a container. The browser and the password vault run as a separate user that the model's tools cannot read.

Deeper dives: [architecture](docs/architecture.md) · [developer guide](docs/development.md).

## Quick start

1. **Install the agent** on a [Mac](#macos) or a [Linux](#linux) machine.
2. **Connect a client.** The Mac app is included and connects by itself. On other devices, open the [web app](https://circulus.top/client/) or the iOS app and scan the pairing code (see [Connect a client](#connect-a-client)).
3. **Pick a model.** In the client, open Settings → Models, choose a provider and paste your key.

## Installation

### macOS

Apple silicon, macOS 11 or later. One dmg installs both the agent and the desktop app; **no Docker or Node.js needed**.

1. Download `Circle_*_macos_arm64.dmg` from the [latest release](https://github.com/circulus-labs/circle-agent/releases). Builds of `dev` are also available from [build-agent](https://github.com/circulus-labs/circle-agent/actions/workflows/build-agent.yml) → Artifacts → `circle-macos-arm64` (requires a GitHub login).
2. Drag `Circle.app` into Applications. The build is not notarized yet, so macOS blocks it the first time: open System Settings → Privacy & Security and click "Open Anyway".
3. Open Circle and click **Start**. The window on this Mac pairs with the agent automatically.

Everything lives in `~/.circle`; the model's working folder is `~/.circle/workspace`. Sandbox details and keeping the Mac awake: [macos/README.md](macos/README.md).

### Linux

For headless machines: a home server, a NAS or a cloud VM (x86_64 or arm64). The agent runs in a container and needs Docker with docker compose.

```bash
git clone https://github.com/circulus-labs/circle-agent.git
cd circle-agent/linux
cp config.example.json config/config.json   # add your model and key
docker compose up -d
docker compose logs agent                   # prints a pairing QR code on first start
```

The image is built by CI as `ghcr.io/circulus-labs/circle-agent:dev`. Updating, switching relays and wiping data: [linux/README.md](linux/README.md).

## Connect a client

| Client | How |
|---|---|
| **Web** | Open [circulus.top/client](https://circulus.top/client/), scan the QR code or paste the pairing code. Credentials are stored encrypted in the browser |
| **Mac desktop** | Included in the dmg and paired with the local agent automatically |
| **iOS** | Scan the QR code with the Circle app or the system camera |
| **Build your own** | See [circle-client](https://github.com/circulus-labs/circle-client): `pnpm web:build` for a static web app, `pnpm dist` for desktop installers, Xcode for iOS |

Pairing codes are single-use and valid for 5 minutes. To create one:

- **Mac:** Settings → General → Add device
- **Linux:** `docker compose exec agent circle-pair`
- **Any paired phone or browser:** Settings → General → Add device (the agent creates it remotely, so you can add a device while away from home)

## Run your own relay

The default relay, `wss://circulus.top/v2/agent`, is open to everyone and only forwards ciphertext. To use your own, deploy `circle-relay` from [circle-gateway](https://github.com/circulus-labs/circle-gateway) and set `CIRCLE_RELAY_URL=wss://your-relay/v2/agent` before starting the agent.

## Build from source

Clone `circle-agent`, `circle-gateway`, `circle-plugins` and `circle-client` side by side and check out the same branch in each (`main` is the latest release, `dev` is in development). Requires Node.js 24.9+ and pnpm 10.

```bash
pnpm install && pnpm test   # unit tests: no Docker, no API tokens spent
pnpm macos:dmg              # all-in-one Mac installer → dist-macos/
pnpm image                  # Linux image circle-agent:dev (needs Docker)
```

What's in the image, the agent-host protocol, where models and keys are stored, environment variables and troubleshooting: **[docs/development.md](docs/development.md)**.

## Repository layout

| Path | What's inside |
|---|---|
| `bundle/` | Circle's agent profile: persona, model providers, sandbox, permission presets |
| `host/` | agent-host: supervises the agent runtime and connects it to the conversation server |
| `browserd/` | The agent's browser and the password vault, running as a separate user |
| `macos/` | The Mac runner and notes |
| `linux/` | Docker compose setup and sample config |
| `scripts/` | Packaging, container entrypoint, `circle-pair`, isolation checks |

### The Circle project

| Repository | What it does |
|---|---|
| **circle-agent** (this repo) | The agent you install: runtime, Circle profile, browser and vault, Mac and Linux packaging |
| [circle-client](https://github.com/circulus-labs/circle-client) | Desktop, iOS and web apps |
| [circle-gateway](https://github.com/circulus-labs/circle-gateway) | The relay, the conversation server and the end-to-end encryption protocol |
| [circle-plugins](https://github.com/circulus-labs/circle-plugins) | Reminders, paper reading, browser and Gmail plugins |
| [circle-docs](https://github.com/circulus-labs/circle-docs) | Product, architecture and roadmap documents |

## Roadmap

- [x] Agent on your own computer (macOS, Linux), no account
- [x] End-to-end encrypted relay, pairing by QR code
- [x] Desktop, iOS and web clients
- [x] Website passwords the model never sees
- [ ] Push notifications on iOS
- [ ] Windows desktop agent
- [ ] Android app
- [ ] Optional always-on hosted agent for when your computer is asleep

## Contributing

Issues and pull requests are welcome. Branch off `dev` and open your pull request against `dev`. Please run `pnpm test` before submitting; the tests use a fake runtime, so they cost nothing.

## Security

Found a vulnerability? Please report it privately through [GitHub security advisories](https://github.com/circulus-labs/circle-agent/security/advisories/new) instead of opening a public issue. What the sandbox and the password vault protect against, and what they don't: [circle-docs/browser-secrets.md](https://github.com/circulus-labs/circle-docs/blob/main/browser-secrets.md).

## License

[MIT](LICENSE). Parts of `browserd/` are adapted from DS-Bot under the Apache License 2.0; see [browserd/LICENSE.DS-Bot](browserd/LICENSE.DS-Bot).

## Acknowledgements

Circle's agent runtime is built on [dsh (DeepSeek Harness)](https://github.com/deepseek-ai/deepseek-harness).
