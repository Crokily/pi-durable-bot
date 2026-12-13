# Security

## Report a vulnerability in private

Use GitHub's private report: [Report a vulnerability](https://github.com/Crokily/pi-durable-bot/security/advisories/new). Only the maintainers see it. Do not open a public issue or pull request for it, and do not post it in a discussion or on social media.

Write what someone can do with it, how to make it happen, `pots --version`, the system and the chat app. Leave out real tokens, keys and people's messages.

We answer in the report, fix it in private, release a fixed version, and then publish the advisory, with credit to you if you want it, so that `npm audit` can tell users to update.

## What counts

A bot has the full control of its computer that its user account has: it runs commands, uses the screen and keeps logins. That is how Pots works, not a vulnerability.

A vulnerability is a way for someone to do what Pots should not let them do, for example:

- a person who may not wake a bot (not on its channel's `wakeFrom`, or not in its places) makes it act, or reads what it keeps;
- a page link, password page, login page or desktop page lets in someone it was not given to, or shows a secret;
- a secret reaches the message log, a chat or a page;
- a release, `install.sh` or `install.ps1` can be changed by someone who is not a maintainer.

## Versions

Only the latest release gets fixes. How to upgrade: [README.md](README.md#quick-start).
