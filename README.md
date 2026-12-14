# Mac Texting

I built a texting assistant that runs on a Mac mini. It answers questions through Apple Messages, books appointments in Apple Calendar, and pauses when I reply from my phone.

The service marked its first real text **sent**. About 40 seconds later, Messages reported that it had failed. [That bug changed how I track every outgoing text.](https://github.com/delivereddotdev/mac-texting/commit/69943754459f20e8f001870c361c38d206df48d4)

## Run the crash demo

On macOS with [Bun](https://bun.sh/) 1.4.5, run these commands from the repo root.

```sh
bun install --frozen-lockfile
bun run demo
```

The [walkthrough](dev/walkthrough.ts) starts the service with a temporary SQLite database. Local substitutes play the parts of Messages, Calendar, and the AI. You can run it without API keys, macOS permissions, or a phone.

Watch for the moment the demo kills the service halfway through a send. The simulated recipient gets the text, but the service never gets a receipt. On restart, it marks the message `in_doubt` and leaves it alone.

## Explore the inbox

Run `bun run ui` and open [127.0.0.1:4318](http://127.0.0.1:4318). This is a separate demo with fictional conversations. Open **Mina Park** to see a message marked **May not have sent**. Try **Take over**, then **Hand back**.

## How a text goes out

1. **Check the conversation.** A repeated signup reuses the existing contact. Just before an AI reply leaves the queue, the service [checks again](src/conversations/sends.ts) that a person hasn't taken over.
2. **Record the attempt.** Before calling Messages through `imsg`, the service writes a send key to SQLite. [Two uniqueness constraints](src/store/schema.ts) prevent a replayed tool call from creating a second message and limit each message to one attempt per route.
3. **Wait for evidence.** The [delivery loop](src/imessage/index.ts) polls Messages for status. Seeing a copy of the outgoing text helps identify it. That copy alone can't prove it went out.
4. **Recover after a crash.** The service marks interrupted sends as uncertain. It [repairs the AI's conversation history](src/agent/repair.ts) from saved tool results so the conversation can continue without repeating the send.

**A duplicate is still possible.** If the first iMessage to a new contact shows as sent for a minute without a delivery receipt, the service tries SMS. If the recipient's phone was offline, both copies can arrive later. [The fallback change](https://github.com/delivereddotdev/mac-texting/commit/c65524b927cd4b079926a8186e46b0b50183a2f1) covers that tradeoff.

## Working on the service

- `bun test` runs the test suite, including [delivery and handoff cases](src/service.test.ts).
- `bun run build` compiles the TypeScript service and the [Swift calendar helper](calendar-helper/main.swift) into `dist/`. The helper requires the macOS Swift toolchain.
- [Configuration](src/config.ts) lists the settings for running beyond the demos. A live setup needs a compatible `imsg` binary, macOS permissions, and a calendar named `Lessons` in iCloud. Live AI replies send conversation context to OpenRouter. The [incoming message filter](src/imessage/wire.ts) admits only one-to-one messages from known contacts.

This public edition preserves the project's development history. Sample conversations, a fictional teacher named Alex, and example settings replace private material. Machine-specific deployment scripts are omitted from the current release.

[MIT license](LICENSE)
