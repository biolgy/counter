# Counter desktop development shortcuts
.DEFAULT_GOAL := help
.PHONY: help build clean desktop dev-desktop

PNPM ?= pnpm

help:
	@echo "make build        Build Counter and check types"
	@echo "make clean        Remove build outputs"
	@echo "make desktop      Start the built Counter desktop app"
	@echo "make dev-desktop  Build and start Counter"

build:
	$(PNPM) run build

clean:
	$(PNPM) run clean

desktop:
	$(PNPM) run start:counter

dev-desktop:
	$(PNPM) run dev:counter
