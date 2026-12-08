# Read-only review runtime

Recon worktrees may have no `node_modules`. Check `test -x node_modules/.bin/vitest` before running a package test. If it is absent, use the main checkout for a baseline:

```bash
main_checkout="$(git worktree list --porcelain | sed -n '1s/^worktree //p')"
(cd "$main_checkout" && pnpm --filter @serai/cli exec vitest run test/cli-help.test.ts)
```

This runs the test on main, so it cannot verify lane changes. To verify changed code, use a writable lane and run `pnpm install` there. Built-mode CLI probes also require `pnpm --filter @serai/core build`; source-mode probes can use `TSX_TSCONFIG_PATH=tsconfig.source.json` from `apps/cli`.
