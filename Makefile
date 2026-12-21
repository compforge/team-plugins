PREFIX ?= $(HOME)/.local

.PHONY: build lint test smoke install
build:
	pnpm build

lint:
	pnpm exec prettier --check "{core,plugins/*,cli}/src/**/*.ts" "{core,plugins/*,cli}/test/**/*.mjs" "cli/web/*" "scripts/*.mjs" "plugins/codex/build.mjs" "cli/build.mjs"
	pnpm check

test:
	pnpm test

smoke:
	pnpm smoke

install:
	pnpm install --frozen-lockfile
	pnpm exec tsc -b cli
	pnpm --filter @compforge/teamwork-cli bundle
	install -d "$(DESTDIR)$(PREFIX)/bin"
	install -m 755 cli/dist/teamwork "$(DESTDIR)$(PREFIX)/bin/teamwork"
