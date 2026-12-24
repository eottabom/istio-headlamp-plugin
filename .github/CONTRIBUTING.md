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

## Development

Use Node.js 22.

```sh
npm ci
npm start          # watch build; open Headlamp desktop to see changes
npm run tsc        # type check
npm run lint       # lint
npm test           # unit tests
npm run build      # production build
npm run package    # tarball for distribution
```

`npm run package` writes `eottabom-istio-headlamp-plugin-<version>.tar.gz`; install it as the
README describes. When copying a build by hand, copy the **contents** of `dist/` and
`package.json` into `plugins/istio-headlamp-plugin/`, so `main.js` sits directly in that
directory. `dev/dev.sh desktop` copies this layout to the desktop app's plugin directory and
any extra paths you pass to it.

### Local dev cluster

Many production SSO roles cannot list Istio CRDs, so develop against a local cluster.
`dev/kind-istio-ambient.sh` builds one: kind, Gateway API and Istio ambient, plus
`dev/sample-istio-config.yaml`, which exercises every view and includes two deliberately
broken resources (a `STATIC` ServiceEntry with no endpoints, and an L7 `AuthorizationPolicy`
targeting a Service that opted out of its waypoint) so the warnings have something to catch.
`dev/traffic-addons.sh` adds Istio's Prometheus addon and `dev/sample-traffic.yaml` for the
Traffic Map.

```sh
./dev/dev.sh cluster   # once: kind + Istio ambient + samples
./dev/dev.sh serve     # build and leave Headlamp running on :4466 (PROFILE=base adds /headlamp on :4467)
./dev/dev.sh e2e       # own containers on :4476 and :4477/headlamp, runs e2e against both; extra args go to `playwright test`
./dev/dev.sh down      # stop the containers
```

`MULTICLUSTER=1` in front of `cluster` and `e2e` works on two kind clusters in one Istio
mesh instead (`dev/kind-istio-multicluster.sh`), for the `@multicluster` tests in
`e2e/tests/multicluster.e2e.ts`. CI runs them when a pull request has the `multicluster`
label.

### Tests

Logic that decides what the UI claims, such as which layer enforces a policy, whether a
ServiceEntry routes nothing or how a host resolves, lives in `src/lib/` as pure functions
with no Headlamp or React imports. Unit tests run it against fixtures captured from a real
Istio ambient cluster:

```sh
npm test
python3 scripts/capture-fixtures.py --context kind-istio-dev   # refresh fixtures
```

`e2e/` holds Playwright tests that load the built plugin into a real Headlamp and check the
pages against the sample mesh. The **E2E** workflow runs them on every pull request that is
ready for review; it does not run again when one merges, since a pull request merges only
once it has passed on a branch up to date with `main`. The tests use Headlamp's `latest`
image, so **E2E daily** runs them on `main` once a day, or by hand from the Actions tab, to
find a Headlamp release that breaks them. If it fails, compare the Headlamp version in the
run summary with that of the last run that passed. To test the same image locally, put
`HEADLAMP_IMAGE=<image@sha256:...>` from the summary in front of `./dev/dev.sh e2e`.

### Layout

```
src/
  resources/      Typed KubeObject subclasses, one file per Istio API group
  registry/       Single source of truth: resource list -> sidebar, routes, columns, details
  components/
    common/       SpecTree (generic renderer), SpecSection, HostLink, Badges
    detail/       Typed detail sections per resource
  ambient/        Mesh Overview and Waypoints pages
  integration/    Sections and columns added to Headlamp's built-in views
  traffic/        Traffic Map page, its graph elements and side panel
  lib/            Pure logic: parsing, mesh state, policy analysis, traffic graph and layout
  stories/        Storybook stories
  __tests__/      Unit tests and captured fixtures
```

Adding a resource means adding one entry to `src/registry/resources.tsx`; routes, sidebar
entries, list columns and the detail page are all derived from it.

## Releasing (maintainers)

Only `eottabom` can run the official release and image publication jobs. Fork owners can
run their own copies of the workflows, but their tokens cannot publish to this repository
or its GHCR package. Keep write access limited to trusted maintainers: someone who can edit
workflows on `main` can also change these checks.

Run **Release** from `main` with the version without `v` and the source branch, `main` or
`release/<version>`. For a selective release, create `release/<version>` from `main` before
deferred changes land; if they already have, start from the last released tag and
cherry-pick only the fixes to ship. The source branch must contain the latest release tag.
The workflow verifies that branch, commits the version, tags it, publishes the release
tarball and updates Artifact Hub metadata on `main`. After releasing from a release branch,
merge it back into `main` so the next release finds the tag. `scripts/artifacthub-manifest.py`
builds the Artifact Hub package page from the README, its install notes from the Install
section and the minimum Headlamp version from Compatibility; edit the README, not the
manifest. A release branch's README needs the `Headlamp v<x.y> or later` line.

The workflow then calls **Publish GitHub Package**, which publishes the same artifact to
GHCR for `linux/amd64` and `linux/arm64`, tagged with the exact version and, for the newest
stable release, `latest`. If that step fails after the release succeeded, rerun
**Publish GitHub Package** with the same version; do not recreate the release. On first
publication, set the package's visibility to **Public** so clusters can pull it without
credentials.

The changelog comes from commit subjects since the previous tag (see [Commits](#commits)),
in both the GitHub release notes and Artifact Hub's `changes` list, so write them for users.
