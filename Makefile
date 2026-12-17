PIO  ?= $(HOME)/.platformio/penv/bin/platformio
# First USB serial port found (USB-UART bridge or the S3's native USB); override with PORT=...
PORT ?= $(firstword $(wildcard /dev/cu.usbserial-* /dev/cu.wchusbserial* /dev/cu.SLAB_USBtoUART* /dev/cu.usbmodem*))
DEMO_PORT ?= 8000
# Hub board: hub_s3 = ESP32-S3 N16R8 (current), hub = the old classic ESP32 hub (spare).
# Flashing the wrong one fails safely: esptool refuses a chip that does not match.
HUB_ENV ?= hub_s3

.PHONY: test build flash-hub flash-web flash-node flash-bench erase-hub backup sounds vendor icons monitor demo clean need-port

need-port:
	@test -n "$(PORT)" || (echo "No USB serial port found: plug the board in, or pass PORT=/dev/cu.xxx (ls /dev/cu.*)" && exit 1)
	@echo "Using port $(PORT)"

HUB_URL ?= http://192.168.4.1

test:                 ## unit tests on the Mac (game engine, arbiter, tuning)
	$(PIO) test -e native

build:                ## compile every firmware
	$(PIO) run -e node -e hub -e hub_s3 -e bench

flash-hub: need-port  ## hub firmware + web UI (history and settings are kept)
	$(PIO) run -e $(HUB_ENV) -t upload --upload-port $(PORT)
	$(PIO) run -e $(HUB_ENV) -t uploadfs --upload-port $(PORT)

flash-web: need-port  ## web UI only: writes the `spiffs` partition, never `userdata`
	$(PIO) run -e $(HUB_ENV) -t uploadfs --upload-port $(PORT)

erase-hub: need-port  ## DANGER: wipes the whole hub flash, including history and settings
	@read -p "Erase ALL hub data (history, settings)? type yes: " a && [ "$$a" = yes ]
	$(PIO) run -e $(HUB_ENV) -t erase --upload-port $(PORT)

backup:               ## download a backup from the hub over Wi-Fi: make backup PIN=<director pin>
	@test -n "$(PIN)" || (echo "usage: make backup PIN=<director pin>" && exit 1)
	curl -fsS -o target-range-backup-$$(date +%Y%m%d-%H%M).jsonl "$(HUB_URL)/api/backup?pin=$(PIN)"
	@ls -l target-range-backup-*.jsonl | tail -1

flash-node: need-port ## mannequin firmware (set the JP1 jumper for mannequin 2)
	$(PIO) run -e node -t upload --upload-port $(PORT)

flash-bench: need-port ## bench-test firmware (no radio)
	$(PIO) run -e bench -t upload --upload-port $(PORT)

monitor: need-port
	$(PIO) device monitor -p $(PORT) -b 115200

demo:                 ## phone UI against the in-browser simulated hub (hit sounds play on #screen)
	@python3 tools/hit_sounds.py
	@echo "open http://localhost:$(DEMO_PORT)/web/?demo"
	python3 -m http.server $(DEMO_PORT)

vendor:               ## rebuild web/vendor (Tailwind CSS, Lucide icons, SweetAlert2) after new tw: classes or icons; commit the result
	cd tools/web-vendor && npm ci --no-audit --no-fund && node build.mjs

icons:                ## re-render the home-screen icons (web/img/*.png) from web/img/icon.svg; commit the result
	sh tools/make_icons.sh

sounds:               ## regenerate the placeholder sounds (countdown + web/sounds/hits; overwrites hits 001-003)
	python3 tools/make_default_countdown.py
	python3 tools/make_test_hit_sounds.py
	python3 tools/hit_sounds.py

clean:
	$(PIO) run -t clean
	rm -rf data/www
