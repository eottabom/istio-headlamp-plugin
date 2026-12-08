# Contributing

## Before starting work

To avoid duplicated work and keep development aligned with the project's direction:

- Discuss the proposed change in an issue before starting implementation.
- Wait for maintainer confirmation before working on an issue, even if it is already open.
- Focus on one open pull request at a time unless otherwise agreed with the maintainer.
- Avoid opening dependent or stacked pull requests without prior discussion.
- Keep pull requests focused on the agreed scope.

Pull requests submitted without prior discussion may be closed at the maintainer's discretion.

We appreciate contributions, but coordination is important to keep the project maintainable and avoid unnecessary review overhead.

## Commits

- One change per pull request. PRs are squash-merged, so the PR title becomes the commit on `main`. Write it as `<type>: <description>`, under 72 characters.
- Types: `feat` (new behaviour), `fix` (bug fix), `security`, `refactor`, `test`, `docs`, `ci`, `chore`. Only `feat`, `fix` and `security` go into the release notes, so pick the type a user would care about.
- Inside the PR, keep the commits in meaningful steps that are easy to review one by one. Squash fix-ups ("fix typo", "address review") into the commit they belong to rather than keeping your development history.
- After pushing or editing the description during review, leave a short comment saying what changed.

## Pull requests

Reviewers read the description before the diff. Keep it short: a long description is harder to review, not easier. Aim for one screen: a few bullets per section, no paragraphs. The [pull request template](pull_request_template.md) has the sections.

- **Problem**: what goes wrong for the user, in one to three lines. Link the issue rather than retelling it.
- **What Istio does** (if relevant): the Istio behaviour the change relies on, with a docs or source link.
- **Change**: one bullet per change a user or reviewer can see, result first. Leave algorithm steps and constants to code comments.
- **Testing**: a behaviour change comes with a test that fails without it. List the tests added or changed, then what you checked by hand. If the UI changes, add before and after screenshots on desktop and on a 375 px wide mobile view. Put the usual checks (`tsc`, `lint`, `test`, `build`, e2e) on one line. If something cannot be tested, say how you checked it.
- **Not covered** (if any): known gaps, one line each, with a link to the follow-up issue.
- **AI usage**: end with one line, `AI usage: None`, or name the tool and what it did. You are responsible for every line of the pull request, whoever wrote it.

Leave out the approaches you tried, how the pull request got here and the commit list. Discuss those in review threads.
