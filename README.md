# sbo-bot

> Tools for automating SBo submissions.

## Github

A webhook for requesting builds of Github PRs. See [github](github) for details.

## Webhook API

An API for processing webhook requests. See [webhook-api](webhook-api) for
details.

Currently handles:

- [codeberg](https://codeberg.org/SlackBuildsOrg/slackbuilds) - requests builds
  of Codeberg PRs.
- [gitlab](https://gitlab.com/SlackBuilds.org/slackbuilds) - requests builds of
  Gitlab MRs.

## Usage

Both webhooks process comments, allowing admins and some contributors to post
comments and request builds and sbo-maintainer-tools checks of built packages.

## Scripts

In [bin](bin), there are some scripts for generating PRs on github or codeberg
or MRs on gitlab for submission tarballs uploaded on slackbuilds.org.

## License

[MIT](LICENSE) © 2023-2026 Andrew Clemons
