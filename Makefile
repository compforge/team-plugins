.PHONY: build lint test smoke
build:
	pnpm build

lint:
	pnpm exec prettier --check "packages/*/src/**/*.ts" "packages/*/test/**/*.mjs" "scripts/*.mjs" "packages/codex/build.mjs"
	pnpm check

test:
	pnpm test

smoke:
	pnpm smoke
