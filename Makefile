.PHONY: build lint test smoke
build:
	pnpm build

lint:
	pnpm exec prettier --check "{core,plugins/*,cli}/src/**/*.ts" "{core,plugins/*,cli}/test/**/*.mjs" "cli/web/*" "scripts/*.mjs" "plugins/codex/build.mjs"
	pnpm check

test:
	pnpm test

smoke:
	pnpm smoke
