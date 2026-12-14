# mac-texting

`mac-texting` is a macOS service for managing appointment requests over iMessage and SMS. It connects website inquiries to Apple Messages, tracks delivery in SQLite, and books appointments in Apple Calendar.

The included configuration is for a tutoring business. When a parent requests a consultation, the service sends a greeting in English, Korean, or Chinese. Staff can answer directly in Messages or enable AI replies to handle questions and find an available time. A staff reply pauses automation for that conversation.

## Requirements

- **Local development** requires macOS and [Bun](https://bun.sh/) 1.4.5. Bun includes SQLite.
- **Live messaging** requires macOS 14 or later, a signed-in Messages account, and [`imsg`](https://github.com/openclaw/imsg) with RPC support for `watch.subscribe`, `send`, and `message.send_status`. Enable Text Message Forwarding on the paired iPhone for SMS.
- **Calendar integration** requires the Swift compiler and an iCloud calendar named `Lessons`.
- **AI replies** require an OpenRouter API key. The default reply mode works without one.

## Local development

```sh
git clone https://github.com/delivereddotdev/mac-texting.git
cd mac-texting
bun install --frozen-lockfile
```

Start the service with local replacements for Messages and Calendar. This configuration writes to `data/local/` and requires no external accounts.

```sh
mkdir -p data/local
env -i PATH="$PATH" HOME="$HOME" \
  TEXTING_DATA_DIR="$PWD/data/local" \
  TEXTING_CONTENT_DIR="$PWD" \
  TEXTING_IMSG_BIN="$PWD/dev/fake-imsg.ts" \
  TEXTING_CALENDAR_BIN="$PWD/dev/fake-calendar.ts" \
  FAKE_IMSG_DB="$PWD/data/local/messages.jsonl" \
  FAKE_CALENDAR_DB="$PWD/data/local/calendar.json" \
  TEXTING_FIRST_TEXT_DELAY_SECONDS=0 \
  bun --no-env-file src/main.ts serve
```

Open the [inbox](http://127.0.0.1:4317). In a second terminal, run the following from the repository root to create an inquiry and simulate an incoming text.

```sh
bun src/main.ts add-lead +14155550126 en --name Dana
FAKE_IMSG_DB="$PWD/data/local/messages.jsonl" \
  bun dev/fake-imsg.ts parent +14155550126 "Is Tuesday afternoon available?"
```

The conversation shows the greeting and Dana's reply. Submitting the same number again returns the existing contact without sending another greeting.

## Live setup

Stop the local service with `Ctrl+C`. Before connecting Messages, replace the [greetings](knowledge/greetings/), [business information](knowledge/business.md), and [assistant instructions](prompt/system.md) with the policies and availability for your business. Review the [model settings](prompt/settings.json) before enabling AI replies.

With Homebrew and the Xcode Command Line Tools installed, build both executables from the repository root.

```sh
brew install steipete/tap/imsg
bun run build
```

Grant the process running `imsg` Full Disk Access to read Messages and allow it to control Messages under **Privacy & Security → Automation**. See the [imsg setup guide](https://github.com/openclaw/imsg#readme) for permission details.

Use a separate data directory for live conversations. Run the calendar authorization command once, then start the service.

```sh
export TEXTING_DATA_DIR="$HOME/Library/Application Support/mac-texting"
export TEXTING_CONTENT_DIR="$PWD"
export TEXTING_IMSG_BIN="$(command -v imsg)"
export TEXTING_CALENDAR_BIN="$PWD/dist/mac-calendar"

./dist/mac-texting authorize-calendar
./dist/mac-texting serve
```

The inbox and HTTP API listen on `127.0.0.1:4317`. The API has no user authentication. Keep it on a trusted host. A new database starts in **First only** mode, so adding a live contact schedules a real greeting.

## Inquiry intake

A local application can submit a contact to [`POST /api/leads`](src/web/index.ts) with a JSON body. Only `phone` is required.

```json
{
  "phone": "+14155550126",
  "name": "Dana",
  "language": "en"
}
```

The response contains `contactId` and `created`. The service matches contacts by normalized phone number. A repeat request returns `created: false`. For a website running on a separate host, use the [Redis queue](src/leads/queue.ts) to pass inquiries to the Mac.

## Reply modes

Set a default for the inbox or override it for an individual contact.

| Mode       | Behavior                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------- |
| First only | Send the configured greeting and leave subsequent replies to staff.                            |
| Auto       | Send the greeting, respond to questions, and schedule appointments using the configured model. |
| Off        | Disable automated texts.                                                                       |

**Take over** pauses automation for a single conversation. **Hand back** returns it to the configured reply mode. The service checks for a takeover again just before sending a queued AI reply.

## Configuration

The [runtime settings](src/config.ts) use environment variables. Timing values are in seconds.

| Variable                           | Default           | Purpose                                             |
| ---------------------------------- | ----------------- | --------------------------------------------------- |
| `TEXTING_PORT`                     | `4317`            | Local inbox and API port                            |
| `TEXTING_TIMEZONE`                 | `America/Chicago` | Scheduling and follow-up time zone                  |
| `TEXTING_FIRST_TEXT_DELAY_SECONDS` | `150`             | Delay before the greeting                           |
| `TEXTING_QUIET_SECONDS`            | `45`              | Wait after the latest incoming text before replying |
| `TEXTING_FOLLOW_UP_SECONDS`        | `150`             | Delay for a follow-up requested by the assistant    |

Optional integrations read credentials from the environment or a file of `KEY=value` entries specified by `TEXTING_SECRETS_FILE`.

- **OpenRouter** uses `OPENROUTER_API_KEY` for AI replies. Conversation context is sent to the model provider.
- **Upstash Redis** uses `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` to process queued website inquiries and staff commands.
- **Operations sync** sends conversation records to `TEXTING_OPS_URL` using `OPS_API_KEY`. Set the URL in the environment.
- **Meta Conversions API** uses `META_PIXEL_ID` and `META_CAPI_ACCESS_TOKEN` for lead, booking, and purchase events.

## Delivery and recovery

The service stores contacts, conversations, and send attempts in `TEXTING_DATA_DIR/app.sqlite`. The [message filter](src/imessage/wire.ts) accepts only one-to-one conversations with known contacts.

Each outgoing message has a [unique send key](src/conversations/sends.ts). SQLite allows one attempt per message per route. The [delivery worker](src/imessage/index.ts) checks Messages for the outcome. If the service stops before it can confirm a send, it marks the message `in_doubt` on restart and leaves it for staff review.

For a contact with no established route, an iMessage that remains sent without a delivery receipt for one minute can trigger SMS fallback. Both copies may arrive if the recipient's device was offline.

## Development commands

| Command                              | Purpose                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `bun test`                           | Run the test suite with temporary databases and local integrations.        |
| `bun run demo`                       | Exercise delivery, process restarts, and conversation recovery end to end. |
| `bun run ui`                         | Serve an isolated inbox with sample conversations on port 4318.            |
| `bun run eval --dry-run --suite all` | Validate conversation scenarios without calling a model.                   |

## License

[MIT](LICENSE)
