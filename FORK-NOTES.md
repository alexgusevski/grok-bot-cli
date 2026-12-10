## gbot: our fork, and how to use it cheaply (10 Dec 2026)

**Status:** works. Upstream `grok-bot-cli` 0.12.5 (npm) broke on Grok Bot app 1.3+ ("404 The request could not be routed", timeouts) and the maintainer stopped merging fixes. We run our fork: `alexgusevski/grok-bot-cli`, branch `alex/fixes`, clone `~/src/grok-bot-cli`, installed with `npm i -g --ignore-scripts ~/src/grok-bot-cli`. It merges community PRs #169 (port token), #175 (descriptor v4) and #179 (1.7+ routing), plus a 180 s gateway timeout (`GROK_BOT_GATEWAY_TIMEOUT_MS`). Light security review: it only talks to `api2.cursor.sh` and the Grok Bot box, and tokens are redacted. 533/533 tests pass. Never `npm i -g grok-bot-cli` from npm: that reinstalls the broken version.
- Bot create and delete work (10 Dec, Grok Bot 1.10): `gbot bots create --name <job> --description "<what>"` makes the bot on the backend (CreateGrokBotTemporalAgent); `gbot bots list` shows it; `gbot bots delete <job>` removes it (DeleteGrokBotAgent). Merged PR #170 (backend profile saves and group create).
- `gbot doctor` may say "app session: not found". Ignore it: calls route through the signed-in account.
- The first call to a sleeping bot takes about 50 s (the box wakes). Never wrap gbot in a timeout under 200 s.
- Update the fork: `cd ~/src/grok-bot-cli && git fetch origin && git merge origin/main && npm run build && npm test`, then reinstall.

**Batch commands (10 Dec, built from an audit of 337 real gbot calls: the waste was call count and failures, not output size):**
- `gbot send <bot> "<whole job>" --batch <ID>`: prepends `BATCH <ID> · if you have already seen this batch id, ignore this copy.` when missing, records the id in `~/.grok-bot-cli/sent.jsonl`, refuses an id already sent (`--force` overrides), and after a 503/timeout checks the thread for the id before any resend (max 40 min).
- `gbot wait <bot> --batch <ID> [--timeout 6h] [--first-delay 10m]`: one blocking call; polls with backoff 60 s to 5 min, retries 404/503/timeouts, prints only the first bot reply after the message with the id, exit 0. Timeout: one line, exit 8. Run it with Bash `run_in_background`. The first reply is often an ack ("Uppfattat…"); for the final result, wait for the file/branch the bot pushes or read `gbot thread <bot> --last-reply`.
- `gbot thread <bot> --grep <TEXT> --max-chars <N> --last-reply`: read back only what you need.
- `gbot doctor --quiet`: one live roster call, prints `ok` or `down: <reason>` (exit 1).
- Timeouts print one clean line; every gateway command now has a 15 min render budget (before: 60 s, so `thread` died with "render elapsed time exceeds 60000ms" while the box woke).

**Use it so your own context stays small:**
1. **One fresh bot per job** (Alex, 10 Dec: "make new bot ... so context is clean"). `gbot bots create --name <job>`, or Alex makes it in the app with + (Ny Bot). Never reuse a long-running bot for unrelated work.
2. **One complete request per send.** Grok is cheap on the plan: put the whole job in one envelope (all days, all terms, output format, where to save). No follow-up chatter.
3. **Results go to files, not chat.** The bot writes JSONL or MD to a repo branch or file. It replies with ONE block of at most 6–10 lines (counts, coverage X/N, commit sha). Ask for nothing else in the reply.
4. **Send safely:** the first line is `BATCH <unique id>` plus "if you have already seen this batch id, ignore this copy". Use the safe-send loop below; never blind retries.
5. **Read without bloat:** `gbot thread <bot> --json --limit 3 > file`, then extract only what you need with a script. Never print full threads into your context.
6. **Don't poll.** Do one check after the expected run time (or a background wait), then read the branch or file the bot pushed.
7. **Use the bot ids** from `gbot bots list` in scripts. Current job bots: `plat-x-history` (f22e8d2f-ce0e-481f-bbb2-cf9530317a35), `story-radar` (b30c7869-94a1-4241-b4e6-2bf57e2aac4f), `jdb-x-profiles` (ce9b528d-979f-40a5-baa8-39dcf05f000b).

