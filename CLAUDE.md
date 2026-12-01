@AGENTS.md

## Claude Code

- Ask the owner a question only through the `AskUserQuestion` tool.
- The plugin install path is `claude plugin marketplace add AojdevStudio/Finance-Guru` then `claude plugin install finance-guru@finance-guru`. The plugin is the source of agents, skills, and hooks for a plugin-mode instance. The checkout path in the README stays fully supported.
- `.claude/settings.json` wires four hooks for repository development. Checkout instances own their settings and run only the product session hook. The plugin ships only `load-fin-core-config.ts`, through `hooks/hooks.json`. That hook prints the instance profile and the ledger's last sync at session start, from `FIN_GURU_DATA_ROOT` or the session directory, and prints nothing outside an instance. The repository also gates PR commands, tracks tool use, and checks the build on stop. Personal plugins are a per-user opt-in in `~/.claude/settings.json` or the gitignored `.claude/settings.local.json`. `docs/reference/hooks.md` describes the hooks and that opt-in.
- `src/CLAUDE.md` loads on its own when you work under `src/`.


<!-- pr-kit:start -->
## Pull requests

- Open every PR with `.dev/pr-kit/open-pr/SKILL.md` and land it with `.dev/pr-kit/land-pr/SKILL.md`. Read the full skill before use.
- The PR body has six fixed sections: Problem, Change, Flow, Proof, Review, Merge danger. CI runs every TLA+ model in `.github/flow-models.txt` at the head. Flow names the entries the PR adds or changes, or says `None: <reason>`. Merge danger names the door and the blast radius.
- The open-pr gate and the `pr-kit` CI check refuse a body that breaks the contract. Fix the body. Never route around either.
<!-- pr-kit:end -->
