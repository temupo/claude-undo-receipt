# receipt

**Claude just did 200 things on your computer. What were they, and can you take them back?**

A skill for Claude Code. Type `/receipt` and get a plain-English list of what Claude did: files, installed programs, settings, and anything that left your computer. Then say "undo 3".

![A page listing what Claude changed, with what can and can't be undone](docs/example.png)

## Use it

| Type | Get |
|---|---|
| `/receipt` | Everything from this conversation |
| `/receipt today` | Everything today, in every project |
| `/receipt undo 3` | Item 3 put back how it was |
| `/receipt page` | A page you can keep |

You can also just ask "did you install anything?" or "what did you send online?"

## Install

You need Claude Code and [Node.js](https://nodejs.org) 18 or newer.

1. On this page, choose **Code**, then **Download ZIP**, and unzip it.
2. Copy the `skills/receipt` folder into the `.claude/skills` folder in your home folder. Make that folder if it isn't there.
3. Start a new Claude Code session and type `/receipt`.

## Isn't this what /rewind does?

`/rewind` is great for taking back Claude's own file edits. It does not cover programs installed, settings changed, files deleted by commands, or things sent online. This lists those too, and tells you plainly when something can't be undone.

## How undo stays safe

- It shows the plan before doing anything.
- It saves the current version to `~/.receipt/backups` first.
- If you changed a file after Claude did, it stops instead of wiping out your work.
- Only text files Claude edited or created with its file tools are restored automatically. For everything else, you get instructions.

## Private by design

It reads the log Claude Code already keeps on your computer. The scripts have no dependencies and never use the internet. Common kinds of passwords and keys are hidden from the list. The list itself becomes part of your Claude conversation, like anything else Claude reads.

## What it can't see

- **Inside programs Claude ran.** If Claude ran `build.py`, the log shows that it ran, not everything it did. Those go under "Not sure" rather than being guessed at.
- **What a website did with a click.** You get the site and what Claude was trying to do.
- **Old sessions.** Claude Code deletes old logs after a while.
- **Every possible command.** It reads commands without running them, so unusual ones can be missed or misread.

## Test it

`npm test` runs it against made-up sessions and real files in a throwaway folder.

MIT license.
