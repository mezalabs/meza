# AGENTS.md

Instructions for AI coding agents (and humans) working in this repository.
Setup, tests and the pre-push hook are in [CONTRIBUTING.md](CONTRIBUTING.md);
deeper references are in [docs/](docs/).

The repository's rules are checks rather than prose. `task check:policy` runs
them (`task check:policy -- --list` names each), and the pre-push hook and CI
run the same script, `scripts/policy/check.mjs`. A failing check says what is
wrong and how to fix it.
