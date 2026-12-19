<p align="center"><img src="public/logo.svg" width="120" alt="WhatsApp Assistant logo"></p>

# WhatsApp Assistant

<p align="center"><b>QR-linked WhatsApp assistant that calls you and talks in Urdu</b></p>

A small website + server that links a **separate assistant WhatsApp number** by QR code or phone-number pairing code,
takes reminders, and at the set time **messages and/or calls your personal number on
WhatsApp and speaks the reminder** on the call.

Built on [Baileys](https://baileys.wiki) (WhatsApp Web protocol) +
[`baileys-voip`](https://baileys.wiki/calls/overview) (voice calls) + `edge-tts`
(free Urdu/English neural voice). With a Gemini API key it also holds a
**two-way Urdu conversation** on the call.

## ⚠️ Read this first

- **Use a separate, spare number for the assistant** — never your main number.
  This uses the unofficial WhatsApp Web protocol; **the number can get banned**,
  especially if it messages/calls people who don't expect it. Only remind yourself /
  people who agreed.
- The assistant number **cannot call itself**, so reminders go from the assistant
  number to your personal number. That's why two numbers are needed.
- **Never share the QR code, pairing code, or the `auth/` folder.** Anyone with them controls the
  assistant WhatsApp account.
- `baileys-voip` is brand new (Dec 2026). Calls may have rough edges; if a call fails,
  the reminder automatically falls back to a WhatsApp message.
- Set a strong `ADMIN_PASSWORD` before exposing the dashboard to the internet.

## How it works

```
Dashboard (browser) ──► Node server ──► Baileys ──► WhatsApp (assistant number)
                          │  ▲                          │ message / voice call
              reminders.json  └── owner commands ───────┘        ▼
                          scheduler (every 15s) ──► TTS audio ──► your phone
```

## Dashboard pages

Login sessions are saved for 30 days (surviving browser close and server
restarts). After login the dashboard has four pages, each with its own
link (`#connection`, `#reminders`, `#category`, `#api-key`; login is `#admin`):

- **WhatsApp Connection** — connection status, QR or phone-number pairing-code linking, reset link, test message/call.
- **Reminders** — create a new reminder and see reminder history
  (pending/done/failed, with filters). Finished reminders are kept in
  history (newest 100).
- **Category** — pick a preset (General, Health & Medicine, Study, Work,
  Business, Personal / Family) or add your own category with instructions
  for how the assistant should talk. The active category shapes call
  conversation (Gemini Live + pipeline) and WhatsApp chat replies.
- **API Key** — paste your own Gemini API key, **Verify** it against
  Google, then save it. A saved key is stored only on the server in
  `data/settings.json`, shown masked (last 4 characters), and used instead
  of the `GEMINI_API_KEY` env var; removing it falls back to the env key.
  Get a key at https://aistudio.google.com/app/api-keys

## Run locally

Requirements: Node.js ≥ 20, FFmpeg on PATH. For voice: `edge-tts`
(`pip install edge-tts`) or `espeak-ng` as offline fallback.

```bash
cp .env.example .env     # edit: ADMIN_PASSWORD, OWNER_NUMBER, DEFAULT_TARGET_NUMBER
npm install
npm start                # http://localhost:3000
```

Or with Docker (includes FFmpeg + edge-tts + espeak-ng):

```bash
cp .env.example .env     # edit as above
docker compose up -d --build
```

## Link the assistant number (QR or phone number)

1. Open the dashboard and log in.
2. On the assistant number's phone: **WhatsApp → Settings → Linked Devices →
   Link a Device**, and scan the QR shown on the dashboard.
   **Or link by phone number:** on the dashboard's WhatsApp Connection page,
   choose the **Phone Number** tab, enter the assistant number with country
   code, tap **Get pairing code**, then in WhatsApp tap
   **"Link with phone number instead"** and enter the 8-character code.
   Codes expire within a few minutes and requests are rate-limited.
3. Status turns **Connected** and shows the assistant number. The session is saved in
   `auth/`, so you only scan once (until you log out / reset).

## Set a reminder

**From the dashboard:** target number (country code, e.g. `923001234567`), text,
date/time, type (message / call / both) → *Reminder set karo*.

**From WhatsApp:** message the assistant number from your `OWNER_NUMBER`:

```
5 minute baad dawa khani hai yaad dilana
remind in 5 minutes dawa khani hai
remind 2026-12-19 17:00 meeting hai
5 baje meeting hai yaad dilana
```

The assistant replies with a confirmation. Only `OWNER_NUMBER` can do this.

**Test first:** use *Test message* / *Test call* on the dashboard with your own number
before trusting a real reminder.

## Deploy on your VPS (behind existing Caddy)

Your VPS already runs Caddy on 80/443, so run this app on localhost:3000 and let
Caddy reverse-proxy a subdomain to it:

```bash
# on the VPS
git clone <your-repo> whatsapp-assistant   # or unzip the project
cd whatsapp-assistant
cp .env.example .env        # set ADMIN_PASSWORD + numbers
docker compose up -d --build
```

1. In Cloudflare, add an **A record** for e.g. `assistant.yourdomain.com` → your VPS IP
   (DNS-only is fine; Caddy will get its own HTTPS certificate).
2. Add to your `Caddyfile`:

   ```
   assistant.yourdomain.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```

3. Reload Caddy (`caddy reload` or restart the service), open
   `https://assistant.yourdomain.com`, log in, scan the QR with the assistant phone.

Set `TZ` in `docker-compose.yml` (default `Asia/Karachi`) so reminder times match
your clock.

## Configuration (.env)

| Variable | Meaning |
|---|---|
| `PORT` | Dashboard port (default 3000) |
| `ADMIN_PASSWORD` | Dashboard password. If empty, dashboard is open — local use only! |
| `OWNER_NUMBER` | Your personal number; only it can send WhatsApp reminder commands |
| `DEFAULT_TARGET_NUMBER` | Pre-filled target on the dashboard |
| `OWNER_REMINDER_TYPE` | `message` \| `call` \| `both` for WhatsApp-set reminders |
| `TTS_PROVIDER` | `gemini` (default when key set) or `edge` to force edge-tts |
| `GEMINI_TTS_MODEL` | Gemini TTS model (default `gemini-3.8-flash-lite-tts`) |
| `GEMINI_TTS_VOICE` | Gemini TTS voice (default `Aoede`, speaking Urdu) |
| `TTS_VOICE` | Fallback edge-tts voice, e.g. `ur-PK-AsadNeural` |
| `EDGE_TTS_BIN` | Path to edge-tts if not on PATH |
| `TTS_COMMAND` | Optional custom TTS command with `{text}` and `{out}` placeholders |
| `GEMINI_API_KEY` | Optional. Enables two-way conversation on calls + Gemini chat replies to the owner |
| `GEMINI_MODEL` | Gemini model (default `gemini-4-hydrogen`) |
| `TALK_MODE` | `live` (default) Gemini Live streaming conversation, or `pipeline` |
| `GEMINI_LIVE_MODEL` | Live model (default `gemini-4-live`, falls back to `gemini-3.8-live`) |
| `GEMINI_LIVE_VOICE` | Live voice (default `Aoede`, speaking Urdu) |

TTS order: `TTS_COMMAND` → Gemini TTS (voice **Aoede**, natural Pakistani Urdu
accent; Roman Urdu is transliterated to Urdu script first) → `edge-tts`
(needs internet) → `espeak-ng` (offline, robotic). Gemini TTS failures fall
back to edge-tts automatically. If all fail, call reminders degrade to a message and the reason is shown
in the reminder list.

## Tests

```bash
npm test   # parser, scheduler, VAD/WAV audio helpers, Gemini reply parsing
```

## Two-way conversation (Gemini)

With `GEMINI_API_KEY` set, call reminders hold a two-way Urdu conversation.
Default mode is **Gemini Live** (`TALK_MODE=live`): native speech-to-speech
streaming with the **Aoede** voice speaking Urdu, so replies start in well
under a second. The call audio (16 kHz PCM) streams straight to Gemini and
its 24 kHz reply audio is resampled and paced back into the call; comfort
noise fills the gaps so the phone never shows "reconnecting". While the
assistant is speaking, incoming audio is gated (echo protection), so you
can't barge in mid-sentence — wait for it to finish, then talk. ~3 minutes
max; 20s of silence or saying Allah Hafiz ends the call politely.

If the Live session can't connect (checked before dialing), the call
automatically falls back to the older pipeline (`TALK_MODE=pipeline` forces
it): energy VAD segments your speech, Gemini replies in Urdu text, and
Gemini TTS (Aoede) speaks it — noticeably slower. Owner WhatsApp messages
that aren't reminder commands also get a Gemini reply in Roman Urdu.
Without the key, calls just play the reminder twice, as before.

## Troubleshooting

- **QR not showing / stuck disconnected:** check server logs; try *Reset link*.
- **"Logged out":** WhatsApp unlinked the device. *Reset link*, then scan again.
- **Call fails but message works:** dashboard status shows why calls are unavailable
  (e.g. `node-datachannel` missing). Reinstall deps / use the Docker image.
- **No voice on call:** check `edge-tts` is installed and the server has internet;
  the reminder result in the list shows the exact TTS error.
