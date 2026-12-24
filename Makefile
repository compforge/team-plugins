PREFIX ?= $(HOME)/.local

.PHONY: build lint test smoke install
build:
	pnpm build

lint:
	pnpm exec prettier --check "{core,plugins/*,cli}/src/**/*.ts" "{core,plugins/*,cli}/test/**/*.mjs" "cli/web/*" "scripts/*.mjs" "plugins/codex/build.mjs" "cli/build.mjs"
	pnpm check

# Exercise shared code and just the host being published.
.PHONY: verify-codex verify-dsh
verify-codex verify-dsh: verify-%:
	pnpm exec prettier --check "{core,cli,plugins/acp,plugins/$*}/src/**/*.ts" "{core,cli,plugins/acp,plugins/$*}/test/**/*.mjs" "cli/web/*" scripts/distribution.mjs scripts/$*.test.mjs cli/build.mjs $(wildcard plugins/$*/build.mjs)
	pnpm exec tsc -b cli plugins/$*
	pnpm --filter ./cli bundle
	pnpm --filter ./plugins/$* bundle
	node --test core/test/*.test.mjs cli/test/*.test.mjs plugins/$*/test/*.test.mjs scripts/$*.test.mjs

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
