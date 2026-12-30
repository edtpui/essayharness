<p align="center">
  <img src="docs/assets/banner.svg" alt="EssayHarness: dictate your stories once, draft essays that sound like you" width="100%">
</p>

<p align="center">
  <a href="https://github.com/edtpui/essayharness/releases/tag/v0.6.2"><img src="https://img.shields.io/github/v/release/edtpui/essayharness?color=e8a33d&style=flat-square" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/edtpui/essayharness?style=flat-square" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/edtpui/essayharness/releases"><img src="https://img.shields.io/github/downloads/edtpui/essayharness/total?style=flat-square" alt="Downloads"></a>
  <a href="https://github.com/edtpui/essayharness/stargazers"><img src="https://img.shields.io/github/stars/edtpui/essayharness?style=flat-square" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-brightgreen?style=flat-square" alt="Node 22.12 or newer">
</p>

<p align="center">
  <strong>Your essays, written from your own stories, in your own voice, on your own machine.</strong>
</p>

Dictate your life experiences once and keep them in a local **experience bank**. When a prompt lands, a Common App essay, a scholarship essay, a club executive application, a cover letter, or any other application that asks what you have done, the essay agent plans against your bank, asks you about the specifics it doesn't have yet, and drafts only what your own material supports. No invented achievements, no generic AI voice, and your notes never live on someone else's server.

Your own API keys, dictation transcribed on your own machine, plain-file local storage, and an agent that asks questions instead of guessing.

## Demo

[![Watch the EssayHarness demo](https://img.youtube.com/vi/ItbbpO_UVjE/hqdefault.jpg)](https://youtu.be/ItbbpO_UVjE)

[Watch the demo on YouTube](https://youtu.be/ItbbpO_UVjE)

**Why experiences win essays**

Grades and activity lists tell an admissions reader, a scholarship committee, or a hiring manager what you have done. The essay is where they decide who you are, and it is judged on character: how you respond to a setback, what you notice, how you treat people. That only comes through in specific moments from your own life, told in your own words. It is also exactly what a language model cannot invent for you. Asked to write from nothing, it produces a smooth essay that could belong to anyone, and readers can tell.

**How EssayHarness matches story to prompt**

Your bank stores each experience with the qualities it shows: skills, outcomes, reflections, the people in it. Paste a prompt and the agent reads it against the whole bank, then proposes two or three angles, each built on the specific experiences that fit it. The match is the point: the right story for a Common App question about failure is rarely your biggest win, and the agent looks for the story that answers the question, not the most impressive one. If the best angle is missing a piece, it asks you for it instead of making it up, and your answer joins the bank for every essay after.

## Why EssayHarness

- **Grounded, not generated.** Drafts are built only from your bank and your answers. A built-in fact check lists anything a draft claims that your material doesn't support.
- **Your voice.** The drafter writes from your dictated notes, your saved quotes, and writing samples you mark, so essays read like you on your best day. Its drafting rules include the [Humanizer](https://github.com/blader/humanizer) anti-AI-tell patterns, so drafts avoid the stock phrases and rhythms that make model writing sound like model writing.
- **Local first.** Everything is plain files in one folder on your machine. Bring your own model key, or run fully local models through Ollama. The desktop app transcribes dictation on your computer too, so nothing needs to leave the machine.
- **Open source, no subscription.** Comparable tools are hosted services that store your stories on their servers and charge by the month. EssayHarness is open source (AGPL-3.0), free to download, and the only ongoing cost is your own model key, if you use one.
- **One bank, every application.** Tell a story once and reuse it across your Common App essay, scholarship applications, personal statements, club and society executive applications, research program statements, and the written questions on job and co-op applications.
- **25+ model providers.** Claude, OpenAI, Gemini, OpenRouter, and many more, plus any OpenAI-compatible endpoint.

## How it works

<p align="center">
  <img src="docs/assets/flow.svg" alt="Capture, bank, draft" width="100%">
</p>

1. **Capture.** Talk through a story (or type, or import a résumé or past essay as `.txt`, `.md` or `.pdf`). Every note is saved first, then sorted in the background into **experiences**: what happened, what you did, outcomes, reflections, skills shown, people, and short quotes in your own words. *Interview me* asks about the themes your bank is missing (setbacks, leadership, service, goals, background…).
   **Upload essays and stories** (`.docx`, `.pdf`, `.txt`, `.md`, up to 20 at once, or drag them in): each is added to the bank and gets a candid review from the coach — what works, what's weak, how to strengthen it, and which prompts it could answer.
2. **Experience bank.** Review and correct everything the agent extracted. Essays only use what's in the bank and in your answers, so fixing a wrong detail here fixes every future draft. *About you* holds facts every essay can use.
   **Graph** shows every experience linked by the qualities and people they share, the essays that use them and the documents they came from. Zoom, pan, filter, search, and click a node to see its connections.
3. **Essays.** Paste the prompt, the length limit and the criteria, then work on the essay in a **chat**: tell it stories, details you forgot, or what to change, by dictation or typing. Each message is kept, saved to your bank when it says something about you, and the coach replies and plans, drafts, revises or fact-checks as needed. The draft panel beside the chat always shows the current version.
   If the application asks several questions, add them all to the one entry: each question gets its own plan, gap questions and drafts with its own length limit, and you work on them in the same chat, switching between them with the question tabs. The coach can see every question and draft in the application, so it will not build two answers on the same story.
   - **Plan:** the agent proposes two or three angles, outlines them against specific experiences, and lists the **gap questions** the essay needs answered.
   - **Questions:** answer by dictation or typing; answers go into the bank too. Re-plan to let it check for anything else.
   - **Draft:** streamed live, in your voice (it uses your quotes, dictated notes and any writing samples you mark), within the limit.
   - **Revise** in your own words ("open with the night shift"), **Cut to limit**, **Edit** by hand, and **Check facts**, which lists anything in the draft your material doesn't support and highlights it.
   Every version is kept.

## Screenshots

![An application with three questions, each with its own plan and drafts, worked on in one chat](docs/images/application-workspace.png)

*One application, three questions. Each question has its own plan, gap questions and drafts, with its own length limit, and all of them are worked on in the one chat. The coach sees every question and draft in the application, so it will not build two answers on the same story.*

![The applications list](docs/images/essays-list.png)

*The applications list: scholarships, admissions essays, a club presidency, a research statement, and co-op cover questions, all in flight at once.*

![The story graph](docs/images/story-graph.png)

*The story graph at full size: 120 experiences linked by the qualities and people they share, with the 16 applications drawing on them. Labels only appear where they fit, and nodes glow in their category colour.*

![The experience bank](docs/images/experience-bank.png)

*The experience bank, 120 stories in. Every story is a plain file on your computer, readable without the app.*

![Local dictation settings](docs/images/dictation-settings.png)

*In the desktop app, dictation runs on your own machine by default, with a local Whisper model that downloads once, after install. Sending audio to Deepgram is an opt-in setting, off unless you choose it.*

*All screenshots use sample data.*

## Download

| Platform | Get it |
| --- | --- |
| Windows | [EssayHarness.Setup.0.6.2.exe](https://github.com/edtpui/essayharness/releases/download/v0.6.2/EssayHarness.Setup.0.6.2.exe) |
| macOS (Apple Silicon) | [EssayHarness-0.6.2-arm64.dmg](https://github.com/edtpui/essayharness/releases/download/v0.6.2/EssayHarness-0.6.2-arm64.dmg) |
| macOS (Intel) | [EssayHarness-0.6.2.dmg](https://github.com/edtpui/essayharness/releases/download/v0.6.2/EssayHarness-0.6.2.dmg) |
| Docker | `docker pull ghcr.io/edtpui/essayharness:0.6.2` |

Builds are currently unsigned, so Windows SmartScreen and macOS Gatekeeper will warn on first launch. On Windows, click **More info**, then **Run anyway**. On macOS, follow the steps below. See the [v0.6.2 release](https://github.com/edtpui/essayharness/releases/tag/v0.6.2) for details.

The app checks for new versions itself: when one is out, a notice appears at the top of the app with a download button, and the desktop app downloads the installer and offers to open it when it arrives. You can check by hand any time in **Settings**, under Updates. Installing an update keeps your experience bank, essays, and settings.

In the Windows and macOS apps, dictation runs locally with a built-in Whisper engine. The Docker image does not include that engine, and a source install has it only if you [add it](#local-dictation-in-a-source-install). The first time you use local dictation, the app downloads its speech model (about 142 MB) into the data folder; after that your audio is transcribed on your computer and is never sent anywhere. Settings also offers Deepgram dictation if you prefer it, but that sends your audio to Deepgram's servers and is not private.

On Windows and Intel Macs the local engine needs a processor with AVX2. Most computers sold since about 2015 have it; some budget Intel Celeron and Pentium models up to about 2020 do not.

### First launch on macOS

EssayHarness is not signed with an Apple Developer certificate yet, so Gatekeeper blocks the first launch. That is expected; the app is safe to open if you downloaded it from the releases page above.

1. Open the `.dmg` and drag **EssayHarness** into your **Applications** folder. Launch it from Applications, not from inside the DMG.
2. macOS shows a warning that Apple could not verify the app, or that it is from an unidentified developer. Click **Done**. Do not click Move to Trash.
3. Open **System Settings**, then **Privacy & Security**, and scroll down to the Security section. There is a note that EssayHarness was blocked, with an **Open Anyway** button.
4. Click **Open Anyway**, confirm with Touch ID or your password, then click **Open Anyway** again in the dialog that follows.
5. EssayHarness launches. Later launches open normally, with no warning.

If the **Open Anyway** button does not appear, or macOS says the app is "damaged and can't be opened" (that message usually just means the download is quarantined, not that the file is broken), remove the quarantine flag in Terminal instead:

```sh
xattr -dr com.apple.quarantine /Applications/EssayHarness.app
```

Then launch the app normally. A fresh download of a new version is quarantined again, so repeat one of these two routes for each new release until the builds are signed and notarized.

## Run it from source

Requires Node.js 22.12 or newer.

```powershell
npm install
npm run dev
```

Open http://127.0.0.1:3400 and add your keys in **Settings**:

- **Anthropic** for Claude (the default writing model is `claude-opus-5-5`), or any of the other API-key providers available (OpenAI, Google Gemini, OpenRouter, xAI, Mistral, DeepSeek, Groq, Together, Fireworks, Cerebras, Hugging Face, NVIDIA, Baseten, Vercel AI Gateway, OpenCode, Meta, Moonshot, Kimi, MiniMax, Z.AI, Ant Ling, Qwen and Xiaomi token plans), or any **OpenAI-compatible endpoint** — e.g. Ollama at `http://localhost:11434/v1` for fully local models. A second, cheaper model can be set for sorting notes. For a local model, see [context size](#context-size-for-local-models).
- **Deepgram** (optional) if you choose Deepgram dictation in Settings, for example because your install has no local engine. The key needs **Member** permission or higher, because the app mints short-lived browser tokens from it (`/v1/auth/grant`); audio goes from the browser to Deepgram directly and never through this server. Deepgram dictation is not private: your audio is transcribed on Deepgram's servers. The local Whisper engine is the safer option and needs no key.

The first time you open the app with an empty bank, it offers a one-minute tour. You can take it again from **Settings**.

For a production build: `npm run build` then `npm start` (both bind to 127.0.0.1:3400).

Keys can also come from environment variables; a key saved in Settings wins. For a source install, copy `.env.example` to `.env.local` and fill it in there. The desktop app does not read `.env` files, only the environment it is started with.

### Context size for local models

A model server reads only as much text as its context size allows, and may drop the rest without an error. The model then misses some of your stories. Two settings need to agree:

- **On the model server,** set a context size large enough for your bank: `OLLAMA_CONTEXT_LENGTH` or `num_ctx` in Ollama, the context length when loading a model in LM Studio. 32,000 tokens or more is a good start if your computer has the memory for it.
- **In Settings,** enter the same number as **Endpoint context size**. The app then shortens what it sends to fit: stories outside the chosen angle are cut to a summary first. Left blank, only a very large bank is shortened. It applies only to the OpenAI-compatible endpoint.

Sorting a note may run for 10 minutes before it is stopped. If your model needs longer, set `SE_JOB_TIMEOUT_MS`, in milliseconds, in the app's environment.

### Local dictation in a source install

A source checkout does not include the local Whisper engine, so **Dictate** has nothing to run until you add it or switch to Deepgram. There are two ways to add it:

- **Build it.** With [CMake](https://cmake.org) and a C++ compiler installed (Visual Studio Build Tools on Windows, Xcode Command Line Tools on macOS), run `node scripts/build-whisper.mjs`. It downloads a pinned version of whisper.cpp, builds it, and puts the engine in `whisper-bin/`, where the app finds it.
- **Use your own.** If you already have whisper.cpp's `whisper-server`, put it on your `PATH`, or set `SE_WHISPER_BIN` to its full path.

Restart the app afterwards. The speech model still downloads from inside the app, once.

## Your data

Everything lives in one folder, `%USERPROFILE%\.essayharness` by default (set `SE_DATA_DIR` to move it). It lives outside the project folder on purpose, so tools or containers that can read your code don't see your notes and keys. Upgrading from v0.1.0: the folder was called `.scholarship-essays` before the rename; on first launch the app moves your existing folder to the new name automatically, so your bank comes with you.

| Path | Contents |
| --- | --- |
| `entries/` | every note and answer, verbatim |
| `experiences/` | the bank |
| `essays/` | briefs, plans, questions, every draft version, the latest fact check |
| `profile.json`, `interview.json`, `settings.json` | as named |
| `onboarding.json` | whether you have seen the first-time tour |
| `trash/` | notes, experiences and essays deleted in the last 30 days |
| `credentials.json` | API keys (never sent to the browser) |
| `usage.jsonl` | one line per model call, with estimated cost for Claude models |

**Deleting.** A deleted note, experience or essay stays in `trash/` for 30 days. **Undo** appears right after you delete it, and **Settings** lists everything recently deleted with a **Restore** button. After 30 days it is removed for good.

**Backup.** In **Settings**, under Your data, **Download a backup** saves one JSON file with your notes, bank, essays, interview questions, profile and settings. API keys, spending history and the trash are not in it. **Restore from a backup** adds whatever is missing on that install and leaves everything already there as it is, so restoring twice changes nothing. Your profile is filled in only if it is blank, and settings only if none have been saved there. A backup file can be restored in the app up to 25 MB; to move more than that, copy the data folder itself while the app is closed.

**Moving only the bank.** On the Experience bank page, **Export bank** downloads your profile, notes and experiences, and **Import bank** reads them into another install. Anything already there is skipped. Essays, settings and API keys are not in that file, so use a backup to keep everything.

If a stored file is damaged, the app says which one, and leaves it out of exports and backups. An unreadable settings, keys, profile or interview file is kept beside the original name as `<name>.json.corrupt-<time>`, and the app starts that file again.

Storage is local, and processing can be too: notes and drafts go to whichever model provider you choose, and dictation with the local Whisper engine is transcribed on your computer. With an Ollama model, nothing leaves your machine. The exception is dictation set to Deepgram in Settings: then your audio goes to Deepgram's servers, which is not private.

Check each program's rules on AI assistance before submitting. The app is built to keep essays factual and in your voice, but you are the author of record.

## Using it from your phone or another device

The server only listens on 127.0.0.1 and refuses API requests addressed to unknown host names (DNS-rebinding protection) or coming from other origins. To use it over Tailscale, keep it on loopback and publish it with `tailscale serve` (HTTPS, which the browser also requires for microphone access), then add the machine's names to `SE_ALLOWED_HOSTS`: in `.env.local` for a source install, or in `.env` next to `docker-compose.yml` for Docker:

```
SE_ALLOWED_HOSTS=my-pc,my-pc.your-tailnet.ts.net
```

## Docker

`docker compose up -d --build` builds a standalone image, keeps data in the `essayharness_data` volume, and publishes on `127.0.0.1:3400`. From inside the container, Ollama on the host is `http://host.docker.internal:11434/v1`.

The image has no local dictation engine. To dictate there, choose Deepgram in **Settings** and add a key; your audio then goes to Deepgram.

## Development

```powershell
npm test          # unit + integration tests against a local fake Anthropic/OpenAI server
npm run typecheck
npm run build
```

| Area | Where |
| --- | --- |
| Model instructions (all prompts) | `server/prompts.ts` |
| Providers: Claude (official SDK, refusal fallbacks, prompt caching), OpenAI-compatible | `server/llm/` |
| Notes → bank extraction and merge rules | `server/bank.ts` |
| Plan, draft, revise, fact check | `server/essays.ts` |
| File storage (atomic writes, per-record locks) | `server/store.ts`, `server/db.ts` |
| API guard (host / origin checks) | `proxy.ts`, `server/security.ts` |
| Dictation (local Whisper sidecar, or Deepgram WebSocket) | `components/dictation.tsx`, `server/whisper.ts`, `public/worklets/pcm-capture.js` |
| Pages | `components/pages/` |

With Claude models the app sends `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`), so a request that the requested model declines is retried server-side on a fallback model instead of failing.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to set up a dev environment and what makes a good pull request, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## License

[AGPL-3.0](LICENSE). If you run a modified version of EssayHarness as a network service, you must make your source available to its users.

## Credits

Inspired by [LearnHarness](https://github.com/amosblomqvist/learnharness).
