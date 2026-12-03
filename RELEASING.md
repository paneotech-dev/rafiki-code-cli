# Releasing Rafiki AI Code CLI

How branches, releases and tags work in this repository (agreed 3 Dec 2026).

## Branches

- `main` is the default branch and always matches what runs in production.
  It moves only after a release is live: by fast-forward to the live commit,
  or by a merge commit "Merge live <product> <date> into main" when `main`
  has commits that are not live. History is never rewritten and `main` is
  never force-pushed or deleted.
- New work happens on `feature/*`, `fix/*` or `release/*` branches cut
  from the live commit (the latest live tag), never from an older line.
- Push every release branch to GitHub before it is deployed, so the live
  commit always exists here.

Public releases also carry the version tag `v<version>` (message
`rafikicode <version>`), which starts the release workflow. `main` moves
to a version's commit only when that version is the latest public release,
not for release candidates.

## Releases and tags

1. Build and test the release branch, then stage it.
2. Deploy it (see the deploy notes for the product).
3. Once it is live and checked, tag the live commit with an annotated tag
   `<product>-<yyyy-mm-dd>-<sha8>`, for example `cli-2026-12-03-bd107e8a`, and push the tag.
4. Bring `main` up to the live commit (fast-forward or merge as above).
5. Post the LIVE line with the commit and rollback in the release queue.

A rollback redeploys an earlier live tag; it does not move `main` back.

## Protection

`main` is meant to be protected: changes by pull request or by the release
account only, no force-push, no deletion. Until the owner turns this on in
the GitHub settings, follow the rules above by hand.
