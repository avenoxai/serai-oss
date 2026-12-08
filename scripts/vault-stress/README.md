# Vault Stress Fixture

Generate a synthetic Obsidian vault locally with `node scripts/vault-stress/generate.mjs /tmp/serai-vault-stress --count 300 --clean`, then manually live-smoke with `hub vault connect /tmp/serai-vault-stress` and `hub vault sync /tmp/serai-vault-stress --apply` in a scratch workspace.
