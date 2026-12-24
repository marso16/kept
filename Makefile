# Kept: Go server (backend/) and React app (frontend/).
# Run from the project root; settings come from .env.

SHELL := /bin/bash
SERVER := backend/bin/server
# Browser tests: Playwright 1.52 cannot use its newer downloaded Chromium
# here, so the system one is used when there is one.
PW_CHROMIUM ?= $(shell command -v chromium 2>/dev/null || echo /snap/bin/chromium)

# Android build on this ARM server (see the notes in frontend/mobile).
ANDROID_HOME ?= $(HOME)/android-sdk
JAVA_HOME ?= /usr/lib/jvm/java-21-openjdk-arm64
KEYSTORE_DIR ?= $(HOME)/.kept-android
ANDROID_DIR := frontend/mobile/android

.PHONY: help build web server run check test e2e db-check backup deploy android clean

help:
	@echo "make build     web app and server"
	@echo "make run       build, then serve on 127.0.0.1:\$$PORT"
	@echo "make check     formatting, vet, prettier and types"
	@echo "make test      Go tests (TEST_DATABASE_URL: a Postgres where throwaway kept_test_* databases can be made)"
	@echo "make e2e       browser tests (E2E_DATABASE_URL: a throwaway database, never kept)"
	@echo "make db-check  does the database's migration history match this build?"
	@echo "make deploy    build, check the database, restart the live server (systemd: kept)"
	@echo "make backup    pg_dump the kept database (container pgdb), encrypt and upload it to R2"
	@echo "make android   signed APK into downloads/ (raise versionCode/versionName first)"

build: web server

web:
	cd frontend && npm run build

server:
	cd backend && go build -o bin/server ./cmd/server

run: build
	./$(SERVER)

check:
	@cd backend && out=$$(gofmt -l cmd internal migrations); \
	  if [ -n "$$out" ]; then echo "not gofmt'ed:"; echo "$$out"; exit 1; fi
	cd backend && go vet ./cmd/... ./internal/... ./migrations/...
	cd frontend && npx prettier --check src && npx tsc --noEmit -p .

test:
	@if [ -z "$$TEST_DATABASE_URL" ]; then echo "set TEST_DATABASE_URL"; exit 1; fi
	cd backend && go test -count=1 ./...

e2e: web
	@if [ -z "$$E2E_DATABASE_URL" ]; then echo "set E2E_DATABASE_URL to a throwaway database"; exit 1; fi
	cd frontend && PW_CHROMIUM=$(PW_CHROMIUM) npx playwright test -c e2e

db-check: server
	./$(SERVER) db-check

backup: server
	@set -euo pipefail; \
	  dump=$$(mktemp --suffix=.dump); trap 'rm -f "$$dump"' EXIT; \
	  docker exec pgdb pg_dump -U ubuntu -Fc kept > "$$dump"; \
	  ./$(SERVER) backup-upload "$$dump"

# The live site: nginx (HTTPS) -> 127.0.0.1:$PORT, run by systemd as "kept".
deploy: build
	./$(SERVER) db-check
	sudo systemctl restart kept
	@port=$$(sed -n 's/^PORT=//p' .env); \
	  for i in $$(seq 20); do \
	    if curl -sf -o /dev/null "http://127.0.0.1:$$port/api/health"; then echo "kept is up"; exit 0; fi; \
	    sleep 1; \
	  done; \
	  echo "kept did not come back; see: journalctl -u kept -n 50"; exit 1

android:
	cd frontend && npm run build && npx cap sync android
	cd $(ANDROID_DIR) && JAVA_HOME=$(JAVA_HOME) ANDROID_HOME=$(ANDROID_HOME) ./gradlew --no-daemon assembleRelease
	@set -euo pipefail; \
	  tools="$(ANDROID_HOME)/build-tools/$$(ls "$(ANDROID_HOME)/build-tools" | sort -V | tail -1)"; \
	  out=$(ANDROID_DIR)/app/build/outputs/apk/release; \
	  set -a; source "$(KEYSTORE_DIR)/keystore.env"; set +a; \
	  mkdir -p downloads; \
	  "$$tools/zipalign" -f -p 4 "$$out/app-release-unsigned.apk" "$$out/aligned.apk"; \
	  JAVA_HOME=$(JAVA_HOME) "$$tools/apksigner" sign --ks "$(KEYSTORE_DIR)/kept.jks" --ks-key-alias kept \
	    --ks-pass env:KEPT_KEYSTORE_PASSWORD --key-pass env:KEPT_KEYSTORE_PASSWORD \
	    --v4-signing-enabled false --out downloads/kept.apk "$$out/aligned.apk"; \
	  JAVA_HOME=$(JAVA_HOME) "$$tools/apksigner" verify downloads/kept.apk; \
	  code=$$(sed -n 's/^ *versionCode \([0-9]*\).*/\1/p' $(ANDROID_DIR)/app/build.gradle); \
	  name=$$(sed -n 's/^ *versionName "\(.*\)".*/\1/p' $(ANDROID_DIR)/app/build.gradle); \
	  printf '{"version_code": %s, "version_name": "%s"}\n' "$$code" "$$name" > downloads/version.json; \
	  echo "built downloads/kept.apk ($$name, code $$code)"

clean:
	rm -rf backend/bin frontend/dist
