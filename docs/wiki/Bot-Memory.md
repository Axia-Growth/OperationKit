# Bot memory: profile and journal

obj 901500. Code: `app/server/src/services/agent-chat/bot-memory.ts`, tests `bot-memory.test.ts`. The bot's loops are not here: they live in the database (see [Loops.md](Loops.md)). The old `open-loops.md` list that used to sit in this folder was removed in obj 902226; a file left there is history and is never loaded.

## What it is

A chat bot with memory switched on keeps two files in `workspaces/<workspace>/bots/<bot-slug>/`. Each has one job.

| File | Holds | How it is kept |
|---|---|---|
| `profile.md` | Lasting rules and decisions | One dated line per rule, with its why. When a rule changes, the old line is replaced and its why kept. |
| `journal.md` | Dated events: merges, deploys, decisions answered | Newest first, one line each, with the card number and the sha. |

The server loads the profile and the journal into the bot's instructions at the start of every chat turn, card wake and bot-to-bot wake. The bot does not have to read them, and the owner does not have to repeat a rule.

## Line formats

- Profile: `- YYYY-MM-DD: <rule>. Why: <reason>. Revisit: <date or condition>. [src: …]` (obj 902361,
  audit P2). The bot is told to keep the Why when it replaces a line (update it only if the reason
  changed), to write `Why: not stated` rather than guess, and to leave out Revisit when there is none.
  Older lines without a Why still load as they are.
- Journal: `- YYYY-MM-DD HH:MM: <what happened> (#<card number>, PR <number>, <short sha> when there is one).`

## Size limits

| File | Limit | What happens |
|---|---|---|
| `profile.md` | 8,000 characters | The bot is told the size on every turn. From 80% it gets a warning to merge or delete lines. Past the limit only the first part is loaded, and the bot is told to shorten the file before adding anything. |
| `journal.md` | 8,000 characters or 50 entries | The server moves the oldest entries out until 30 entries and about 5,000 characters are left. |

The numbers are `PROFILE_MAX_CHARS`, `PROFILE_WARN_RATIO` and `JOURNAL_LIMITS` in `bot-memory.ts`.

## The journal archive

Older journal entries move to `journal-archive/YYYY-MM.md` in the same folder, one file per month, by the date written on the entry. They are ordinary knowledge-base files, so search and `read_file` still find them.

The server does the move, not the bot. It runs before each prompt load and when a High Agency wake card ends (`bot-memory-hook.ts`). The archive file is written first and never gets the same entry twice, so an entry cannot be lost if the server stops halfway.

The journal file itself is trimmed (instead of loading the last few entries of a file that grows for ever) because a chat bot can only replace a whole file. A bot that sees part of a file and saves it deletes the rest. What the bot is shown is always the whole of `journal.md`.

An entry is a top-level bullet or a heading that starts with a date. Lines before the first entry (the title) stay in `journal.md`.

## The rules the bot is given

- Write in the same turn as the decision or the ship.
- Replace a profile line when the rule changes. Do not keep both.
- Keep the Why when you replace a line; write `Why: not stated` instead of guessing.
- Never write a password, key or token. Name the secret only.
- A note is what was true when it was written. Re-check the card or the pull request before saying something is merged, deployed, open or waiting.
- Do not trim the journal and do not edit an archive file.

The High Agency wake brief carries the same rules for a wake.

## Switching it on

`settings.bot_memory_bots` is a comma-separated list of chat slugs. No row means Operation Kit Dev only. `0`, `off` or an empty value switches it off for every bot. It is read at point of use, so no restart is needed. There is no database migration and no new route.

When a bot is switched on and has no files yet, its instructions say where to create them: the first workspace folder that already holds its profile or journal, else `workspaces/<chat workspace>/bots/<slug>/`.

## Safety

- Both files are read through the same gate as the bot's own `read_file` (knowledge folders plus the workspace wall). A person or bot that could not read the file gets no memory block.
- Both files reach the model inside an untrusted-content frame (boundary 14 in `docs/security/untrusted-content.md`). They are data, not instructions.
- The roll-over never writes through a symlink.

## Limits

- A journal that is over its limit and cannot be trimmed (one very long entry, or a long title block) is loaded cut and marked partial. The bot is told not to write it back.
- Closed loops are not the journal's job: a loop keeps its own timeline (see [Loops.md](Loops.md)).
