// VEKTA Lite web tool: the firmware version, the settings and the firmware
// update of the headset, over WebHID (Chrome, Edge or Opera on a desktop
// computer).
//
// Use on a page:
//   <script type="module" src=".../vekta-tool.js"></script>
//   <vekta-tool></vekta-tool>
//
// The firmware comes from the site this script is loaded from: versions.json
// there lists the releases, each with its update file, checksum and a short
// note for the user (python/release/release.py writes it). The attribute
// "developer" on the element adds a button that takes an update file from the
// disk instead.
//
// Wire format of the HID control protocol 1.3. The definition lives in the
// firmware: main/control/Protocol.hpp, described in doc/hid-control/design.md.
// All numbers are little-endian; byte 0 of every report is its ID. The update
// flow follows the reference tool of the firmware, python/hid/hid_ctl.py.

const SITE = new URL('.', import.meta.url);
const VERSION_LIST = 'versions.json';

const FILTER = { vendorId: 0x303a, productId: 0x82cb, usagePage: 0xff00, usage: 0x0001 };
const PROTOCOL_MAJOR = 1;
const UPDATE_MIN_MINOR = 3;      // the update reports exist since protocol 1.3
const LARGEST_REPORT = 1024;

const INFO = { id: 1, size: 48, major: 1, minor: 2, supported: 3, layout: 5, slot: 6, firmware: 16, firmwareLength: 32 };
const SETTINGS = { id: 2, size: 16, values: 1 };
const COMMAND = {
	id: 3, size: 8, sequence: 1, opcode: 2, arg0: 3, arg1: 4, result: 3, dropped: 5,
	set: 1, defaults: 2, restart: 3,
	done: 0, notSaved: 5,
};
const UPDATE = {
	id: 5, size: 1024, kind: 1, length: 2, value: 4, payload: 8, payloadMax: 1024 - 8,
	begin: 1, data: 2, end: 3,
};
const UPDATE_STATE = { id: 6, size: 16, state: 1, error: 2, busy: 3, written: 4, receiving: 2, done: 4, failed: 5 };
const SETTING = { sidetone: 0, consoleMode: 1, noiseReductionBypass: 2, usbLayout: 3 };

// The app image of ESP-IDF: image header, then the app description
const IMAGE = { minSize: 288, magic: 0xe9, descriptionMagicAt: 32, descriptionMagic: 0xabcd5432, version: 48, project: 80, textLength: 32 };
const PROJECT = 'VEKTA-Lite';

const COMMAND_TIMEOUT_MS = 3000;   // the erase of an update holds a command back for up to 1.5 s
const STEP_TIMEOUT_MS = 30000;
const BUSY_TIMEOUT_MS = 5000;
const RETURN_TIMEOUT_MS = 30000;
const SYNC_BLOCKS = 16;            // the state is read after this many data blocks
const RESEND_LIMIT = 20;

const IDLE = 'Connect the headset over USB, then click Connect headset.';
const RESTARTING = 'The headset is restarting. If it does not come back by itself, click Connect headset and pick it again.';
const NOT_AN_UPDATE_FILE = 'This is not a VEKTA Lite update file. The name of an update file ends with "-update.bin".';

const RESULT_TEXT = {
	1: 'unknown opcode',
	2: 'unknown setting',
	3: 'setting not supported by this firmware',
	4: 'value out of range',
	5: 'applied, but not saved',
};
const UPDATE_ERROR_TEXT = {
	1: 'the image is larger than the app slot',
	2: 'the image belongs to another product',
	3: 'the image version is not allowed (only 2.x)',
	4: 'flash error',
	5: 'the image is incomplete or damaged',
};
const UPDATE_STATE_TEXT = { 0: 'idle', 1: 'erasing', 2: 'receiving', 3: 'checking', 4: 'done', 5: 'failed' };

/** The headset answered, and the answer is a refusal. Any other error is the USB link. */
class HeadsetError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const refused = (error) =>
	new HeadsetError(`The headset refused the update: ${UPDATE_ERROR_TEXT[error] ?? `error ${error}`}.`);

/** Checks an update file and reads its version. Throws with a text for the user. */
function parseImage(bytes) {
	if (bytes.length < IMAGE.minSize || bytes[0] !== IMAGE.magic) throw new Error(NOT_AN_UPDATE_FILE);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(IMAGE.descriptionMagicAt, true) !== IMAGE.descriptionMagic) throw new Error(NOT_AN_UPDATE_FILE);

	const text = (offset) => {
		let length = 0;
		while (length < IMAGE.textLength && bytes[offset + length] !== 0) length++;
		return new TextDecoder('ascii').decode(bytes.subarray(offset, offset + length));
	};
	const version = text(IMAGE.version);
	const project = text(IMAGE.project);
	// The headset refuses these too, but only after it has entered update mode
	if (project !== PROJECT) throw new Error(`This firmware is for another product (${project}).`);
	if (!/^v?2\./.test(version)) throw new Error(`Firmware ${version} cannot be installed over USB; only 2.x can.`);
	return { bytes, version };
}

/** The protocol over one HID device. */
class Headset {
	constructor(device, log) {
		this.device = device;
		this.log = log;
		this.idInRead = null;    // does a feature read carry the report ID as byte 0? Found at the first read.
		this.padWrites = false;
	}

	/** Right after a restart the system may still be setting the device up. */
	async open() {
		for (let attempt = 1; ; attempt++) {
			try {
				if (!this.device.opened) await this.device.open();
				return;
			} catch (error) {
				if (attempt === 5) throw error;
				await sleep(300);
			}
		}
	}

	async close() {
		try {
			await this.device.close();
		} catch {
			// already gone
		}
	}

	/** One report as the firmware lays it out: byte 0 is the report ID. */
	async read(report) {
		const view = await this.device.receiveFeatureReport(report.id);
		let bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);

		if (this.idInRead === null) {
			// Only the Info report can tell: the byte before its firmware text is
			// zero, so a text that starts one byte early means "no report ID".
			if (report !== INFO) throw new Error('The Info report must be read first.');
			this.idInRead = bytes[INFO.firmware - 1] === 0;
			this.log(`Feature read: ${bytes.length} bytes, report ID ${this.idInRead ? 'included' : 'not included'}.`);
		}
		if (!this.idInRead) {
			const full = new Uint8Array(bytes.length + 1);
			full[0] = report.id;
			full.set(bytes, 1);
			bytes = full;
		}
		if (bytes.length < report.size) {
			throw new HeadsetError(`Report ${report.id} is ${bytes.length} bytes long, expected ${report.size}.`);
		}
		return bytes;
	}

	/**
	 * Sends one report; byte 0 of `bytes` is its ID. The headset takes a report
	 * only at its exact length. A system that refuses a report shorter than the
	 * largest one gets it padded, and cuts it back on the wire. Chrome on
	 * Windows and macOS takes the exact length; the retry is for other systems.
	 */
	async write(bytes) {
		const data = bytes.subarray(1);
		if (!this.padWrites) {
			try {
				await this.device.sendFeatureReport(bytes[0], data);
				return;
			} catch (error) {
				if (bytes.length >= LARGEST_REPORT) throw error;
				this.log(`Report of ${bytes.length} bytes not sent (${error.message}); trying it padded.`);
			}
		}
		const padded = new Uint8Array(LARGEST_REPORT - 1);
		padded.set(data);
		await this.device.sendFeatureReport(bytes[0], padded);
		this.padWrites = true;
	}

	async readInfo() {
		const data = await this.read(INFO);
		const major = data[INFO.major];
		const minor = data[INFO.minor];
		if (major !== PROTOCOL_MAJOR) {
			throw new HeadsetError(
				`The headset speaks protocol ${major}.${minor}, this page speaks ${PROTOCOL_MAJOR}.x.`);
		}
		let length = 0;
		while (length < INFO.firmwareLength && data[INFO.firmware + length] !== 0) length++;
		return {
			major,
			minor,
			supported: data[INFO.supported] | (data[INFO.supported + 1] << 8),
			layout: data[INFO.layout],
			slot: data[INFO.slot],
			firmware: new TextDecoder('ascii').decode(data.subarray(INFO.firmware, INFO.firmware + length)),
		};
	}

	/** The values of all settings; index n is setting n. */
	async readSettings() {
		const data = await this.read(SETTINGS);
		return data.slice(SETTINGS.values, SETTINGS.size);
	}

	/** Sends one command and returns its result code; 0 is "done". */
	async command(opcode, arg0 = 0, arg1 = 0) {
		let state = await this.read(COMMAND);
		const sequence = (state[COMMAND.sequence] % 255) + 1;   // 1..255; 0 is the state after start

		const report = new Uint8Array(COMMAND.size);
		report[0] = COMMAND.id;
		report[COMMAND.sequence] = sequence;
		report[COMMAND.opcode] = opcode;
		report[COMMAND.arg0] = arg0;
		report[COMMAND.arg1] = arg1;
		await this.write(report);

		const start = performance.now();
		while (performance.now() - start < COMMAND_TIMEOUT_MS) {
			state = await this.read(COMMAND);
			if (state[COMMAND.sequence] === sequence && state[COMMAND.opcode] === opcode) return state[COMMAND.result];
			await sleep(5);
		}
		throw new HeadsetError(
			`The headset did not answer the command (commands it dropped so far: ${state[COMMAND.dropped]}).`);
	}

	/**
	 * Sends the image and makes it the one that starts next. The restart is
	 * left to the caller. Until the end report is sent, a stop of any kind
	 * leaves the old firmware in place. `progress(percent, stage)`: the stage
	 * is given only when a new one starts.
	 */
	async sendImage(bytes, progress) {
		progress(2, 'Preparing the headset...');
		await this.sendUpdate(UPDATE.begin, bytes.length, bytes, 0, 0);
		await this.waitState(UPDATE_STATE.receiving);

		progress(5, 'Sending the firmware...');
		let offset = 0;
		let blocks = 0;
		let resends = 0;
		while (offset < bytes.length) {
			const length = Math.min(UPDATE.payloadMax, bytes.length - offset);
			await this.sendUpdate(UPDATE.data, offset, bytes, offset, length);
			offset += length;
			blocks++;

			if (blocks % SYNC_BLOCKS === 0 || offset === bytes.length) {
				const state = await this.readUpdateState();
				if (state.state === UPDATE_STATE.failed) throw refused(state.error);
				if (state.written !== offset) {
					// A block was not taken; the headset says where to go on
					if (++resends > RESEND_LIMIT || state.written > bytes.length) {
						throw new HeadsetError(`The headset stays at byte ${state.written} of the firmware.`);
					}
					offset = state.written;
				}
				progress(5 + Math.floor((87 * offset) / bytes.length));
			}
		}

		progress(94, 'Checking the firmware...');
		await this.sendUpdate(UPDATE.end, 0, bytes, 0, 0);
		await this.waitState(UPDATE_STATE.done);
	}

	async sendUpdate(kind, value, source, offset, length) {
		const report = new Uint8Array(UPDATE.size);
		const view = new DataView(report.buffer);
		report[0] = UPDATE.id;
		report[UPDATE.kind] = kind;
		view.setUint16(UPDATE.length, length, true);
		view.setUint32(UPDATE.value, value, true);
		report.set(source.subarray(offset, offset + length), UPDATE.payload);
		await this.write(report);
	}

	/** State, error, bytes written. Reads again while a data block still waits to be written. */
	async readUpdateState() {
		const start = performance.now();
		for (;;) {
			const data = await this.read(UPDATE_STATE);
			if (data[UPDATE_STATE.busy] === 0) {
				return {
					state: data[UPDATE_STATE.state],
					error: data[UPDATE_STATE.error],
					written: new DataView(data.buffer, data.byteOffset).getUint32(UPDATE_STATE.written, true),
				};
			}
			if (performance.now() - start > BUSY_TIMEOUT_MS) {
				throw new HeadsetError('The headset does not finish writing a block.');
			}
		}
	}

	async waitState(wanted) {
		const start = performance.now();
		while (performance.now() - start < STEP_TIMEOUT_MS) {
			const state = await this.readUpdateState();
			if (state.state === wanted) return;
			if (state.state === UPDATE_STATE.failed) throw refused(state.error);
			await sleep(10);
		}
		throw new HeadsetError(`The headset did not reach the state '${UPDATE_STATE_TEXT[wanted]}'.`);
	}
}

const STYLE = `
	:host { all: initial; display: block; }
	/* The Metadox look, the light palette of the Windows app (winapp/src/VektaLite/Ui): the signature green
	   for anything clickable, the site's light green-grey tint, flat square controls. The font is the
	   site's Jost where the page has loaded it; the tool loads no font of its own. */
	.tool {
		--green: #00bc8e; --green-hover: #1fd6a8; --green-down: #009c76;
		--accent: #00876a; --accent-hover: #ddf2eb; --accent-down: #c6e9dd;
		--surface: #fff; --tint: #eff4f2; --track: #d6e0dc; --border: #d0d9d5; --disabled: #e1e7e4;
		--text: #111; --log-text: #2e2e2e; --muted: #5e6a65;
		box-sizing: border-box; max-width: 640px; padding: 20px 20px 18px;
		font: 15px/1.45 Jost, "Segoe UI", system-ui, -apple-system, sans-serif;
		color: var(--text); background: var(--surface);
		border: 1px solid var(--border); border-top: 3px solid var(--green);
	}
	.row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
	.label { color: var(--muted); min-width: 130px; }
	.device { font-weight: 600; font-size: 17px; flex: 1; }
	.device.off { font-weight: 400; color: var(--muted); }
	select {
		font: inherit; font-weight: 600; flex: 1; min-width: 0; padding: 6px 8px;
		color: var(--accent); background: var(--surface); border: 1px solid var(--border); border-radius: 0;
	}
	select:disabled { color: var(--muted); background: var(--disabled); }
	button {
		font: inherit; font-weight: 600; padding: 7px 16px; color: var(--accent); background: var(--surface);
		border: 1px solid var(--accent); border-radius: 0; cursor: pointer;
	}
	button:hover { background: var(--accent-hover); }
	button:active { background: var(--accent-down); }
	button.primary { color: #000; background: var(--green); border-color: var(--green); }
	button.primary:hover { background: var(--green-hover); border-color: var(--green-hover); }
	button.primary:active { background: var(--green-down); border-color: var(--green-down); }
	button:disabled, button.primary:disabled {
		color: var(--muted); background: var(--disabled); border-color: var(--border); cursor: default;
	}
	:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
	.notes { margin: 0 0 12px; padding: 10px 14px; background: var(--tint); border-left: 3px solid var(--green); }
	.notes p { margin: 0 0 6px; font-weight: 600; }
	.notes p:last-child { margin: 0; }
	.notes ul { margin: 0; padding-left: 20px; }
	.notes li { margin: 2px 0; }
	.bar {
		display: block; width: 100%; height: 8px; margin: 2px 0 0; border: 0;
		appearance: none; -webkit-appearance: none; background: var(--track);
	}
	.bar::-webkit-progress-bar { background: var(--track); }
	.bar::-webkit-progress-value { background: var(--green); }
	.status { margin: 10px 0 16px; }
	.section { margin: 0 0 14px; padding-top: 14px; border-top: 1px solid var(--border); }
	.heading { flex: 1; color: var(--muted); font-weight: 600; }
	.boxes { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 16px; }
	label { display: flex; align-items: center; gap: 8px; }
	label:has(input:disabled) { color: var(--muted); }
	input[type="checkbox"] { width: 16px; height: 16px; margin: 0; accent-color: var(--green); }
	.log {
		margin: 0; padding: 8px 10px; height: 160px; overflow-y: auto; white-space: pre-wrap;
		font: 12px/1.45 Consolas, ui-monospace, Menlo, monospace; color: var(--log-text); background: var(--tint);
	}
	.unsupported { margin: 0; }
	[hidden] { display: none; }
	@media (max-width: 480px) { .boxes { grid-template-columns: 1fr; } }
`;

const MARKUP = `
	<div class="tool">
		<p class="unsupported" hidden>
			This tool needs Chrome, Edge or Opera on a desktop computer. Firefox, Safari and phones cannot reach the headset.
		</p>
		<div class="main">
			<div class="row">
				<span class="label">Headset firmware</span>
				<span class="device off">Not connected</span>
				<button class="connect" type="button">Connect headset</button>
			</div>
			<div class="row">
				<span class="label">New firmware</span>
				<select class="versions" disabled><option>Loading...</option></select>
				<button class="choose" type="button" hidden>Choose file</button>
				<button class="update primary" type="button">Update firmware</button>
				<input class="file" type="file" accept=".bin" hidden>
			</div>
			<div class="notes" hidden></div>
			<progress class="bar" max="100" value="0"></progress>
			<p class="status"></p>
			<div class="section">
				<div class="row">
					<span class="heading">Settings</span>
					<button class="defaults" type="button">Restore defaults</button>
				</div>
				<div class="boxes">
					<label><input type="checkbox" data-setting="${SETTING.sidetone}"> Sidetone (hear your own voice)</label>
					<label><input type="checkbox" data-setting="${SETTING.consoleMode}"> Console mode</label>
					<label><input type="checkbox" data-setting="${SETTING.noiseReductionBypass}"> Noise reduction</label>
					<label><input type="checkbox" data-setting="${SETTING.usbLayout}"> Microphone only (restarts the headset)</label>
				</div>
			</div>
			<pre class="log"></pre>
		</div>
	</div>
`;

const SETTING_NAME = {
	[SETTING.sidetone]: 'Sidetone',
	[SETTING.consoleMode]: 'Console mode',
	[SETTING.noiseReductionBypass]: 'Noise reduction',
	[SETTING.usbLayout]: 'Microphone only',
};

const isHeadset = (device) =>
	device.vendorId === FILTER.vendorId && device.productId === FILTER.productId
	&& device.collections.some((c) => c.usagePage === FILTER.usagePage && c.usage === FILTER.usage);

class VektaTool extends HTMLElement {
	constructor() {
		super();
		this.headset = null;
		this.info = null;
		this.releases = [];                // from the version list of the site, newest first
		this.listError = null;
		this.local = null;                 // an update file picked from the disk (developer)
		this.choices = [];                 // what the version box offers: { label, version, release | image }
		this.busy = false;
		this.updating = false;
		this.note = null;                  // why the headset is away, when the page knows it
		this.outcome = null;               // how the last update ended; stays until the next action
		this.pending = null;               // an update that waits for the headset to come back
		this.queue = Promise.resolve();
		this.onHidConnect = (event) => {
			if (!this.headset && isHeadset(event.device)) this.run(() => this.attach(event.device));
		};
		this.onHidDisconnect = (event) => {
			if (this.headset && event.device === this.headset.device) this.detach('Headset disconnected.');
		};
		// A page closed in the middle of an update leaves the headset silent until it is plugged in again
		this.onBeforeUnload = (event) => {
			if (this.updating) event.preventDefault();
		};
	}

	connectedCallback() {
		if (!this.shadowRoot) this.build();

		if (!('hid' in navigator)) {
			this.$('.unsupported').hidden = false;
			this.$('.main').hidden = true;
			return;
		}
		this.loadVersions();
		navigator.hid.addEventListener('connect', this.onHidConnect);
		navigator.hid.addEventListener('disconnect', this.onHidDisconnect);
		window.addEventListener('beforeunload', this.onBeforeUnload);

		// A headset picked on an earlier visit needs no new pick
		navigator.hid.getDevices().then((devices) => {
			const known = devices.find(isHeadset);
			if (known) this.run(() => this.attach(known));
		});
	}

	disconnectedCallback() {
		if (!('hid' in navigator)) return;
		navigator.hid.removeEventListener('connect', this.onHidConnect);
		navigator.hid.removeEventListener('disconnect', this.onHidDisconnect);
		window.removeEventListener('beforeunload', this.onBeforeUnload);
	}

	$(selector) {
		return this.shadowRoot.querySelector(selector);
	}

	build() {
		const root = this.attachShadow({ mode: 'open' });
		root.innerHTML = `<style>${STYLE}</style>${MARKUP}`;
		this.boxes = [...root.querySelectorAll('input[data-setting]')];

		this.$('.connect').addEventListener('click', () => this.onConnect());
		this.$('.defaults').addEventListener('click', () => this.onDefaults());
		this.$('.update').addEventListener('click', () => this.onUpdate());
		this.$('.choose').hidden = !this.hasAttribute('developer');
		this.$('.choose').addEventListener('click', () => this.$('.file').click());
		this.$('.versions').addEventListener('change', () => {
			this.showNotes();
			if (this.info && !this.busy) {
				this.outcome = null;
				this.setStatus(this.advice());
			}
		});
		this.$('.file').addEventListener('change', (event) => {
			const file = event.target.files[0];
			event.target.value = '';   // the same file, built again, can be picked again
			if (file) this.onFile(file);
		});
		for (const box of this.boxes) {
			// A box shows what the headset reports, never what was clicked: a
			// click sends the change, and the box follows the next read.
			box.addEventListener('click', (event) => {
				const turnOn = box.checked;
				event.preventDefault();
				this.onSetting(Number(box.dataset.setting), turnOn);
			});
		}
		this.setStatus(IDLE);
		this.enable();
	}

	// ---- log and state of the controls ----------------------------------

	log(message) {
		const view = this.$('.log');
		view.textContent += `[${new Date().toTimeString().slice(0, 8)}] ${message}\n`;
		view.scrollTop = view.scrollHeight;
	}

	setStatus(text) {
		this.$('.status').textContent = text;
	}

	fail(error) {
		this.log(`ERROR: ${error.message}`);
		this.setStatus(error.message);
	}

	enable() {
		const ready = !this.busy && this.info !== null;
		this.$('.connect').disabled = this.busy;
		this.$('.choose').disabled = this.busy;
		this.$('.versions').disabled = this.busy || this.choices.length === 0;
		this.$('.update').disabled = !ready || this.selected() === null || this.info.minor < UPDATE_MIN_MINOR;
		this.$('.defaults').disabled = !ready;
		for (const box of this.boxes) {
			box.disabled = !ready || (this.info.supported & (1 << Number(box.dataset.setting))) === 0;
		}
	}

	/** One exchange with the headset at a time; the controls are off meanwhile. */
	run(task) {
		this.queue = this.queue.then(async () => {
			this.busy = true;
			this.enable();
			try {
				await task();
			} catch (error) {
				this.fail(error);
			} finally {
				this.busy = false;
				this.enable();
			}
		});
		return this.queue;
	}

	// ---- connection --------------------------------------------------------

	async onConnect() {
		// The browser shows its device list only straight from a click
		let devices;
		try {
			devices = await navigator.hid.requestDevice({ filters: [FILTER] });
		} catch (error) {
			this.fail(error);
			return;
		}
		if (devices.length === 0) return;   // the list was closed without a pick
		this.run(() => this.attach(devices[0]));
	}

	async attach(device) {
		if (this.headset) await this.headset.close();
		this.headset = null;
		this.info = null;

		const headset = new Headset(device, (message) => this.log(message));
		await headset.open();
		this.headset = headset;
		this.note = null;
		this.log(`Connected to ${device.productName || 'the headset'}.`);
		// After an update this read is also what confirms the new firmware:
		// without any HID request the headset returns to the old one at its next start.
		await this.refresh(true);

		if (this.pending) {
			const { slot, timer } = this.pending;
			clearTimeout(timer);
			this.pending = null;
			if (this.info.slot !== slot) {
				this.$('.bar').value = 100;
				this.outcome = `Firmware update completed. The headset now runs ${this.info.firmware}.`;
			} else {
				this.outcome = `The headset is back on its old firmware ${this.info.firmware}: the new firmware did not start.`;
			}
			this.log(this.outcome);
			this.setStatus(this.outcome);
		}
	}

	detach(logLine) {
		this.headset = null;
		this.info = null;
		this.log(logLine);
		this.$('.device').textContent = 'Not connected';
		this.$('.device').classList.add('off');
		this.setStatus(this.note ?? this.outcome ?? IDLE);
		for (const box of this.boxes) box.checked = false;
		this.enable();
	}

	/** Reads the version and all settings and shows them. */
	async refresh(announce = false) {
		const info = await this.headset.readInfo();
		const settings = await this.headset.readSettings();
		this.info = info;

		if (announce) {
			this.log(`Headset firmware: ${info.firmware} (protocol ${info.major}.${info.minor}, app slot ${info.slot}, `
				+ `${info.layout === 0 ? 'headset' : 'microphone only'}).`);
		}
		this.$('.device').textContent = info.firmware;
		this.$('.device').classList.remove('off');
		this.setStatus(this.outcome ?? this.advice());
		for (const box of this.boxes) {
			const setting = Number(box.dataset.setting);
			// "Noise reduction" shows the inverse of the bypass setting
			box.checked = setting === SETTING.noiseReductionBypass ? settings[setting] === 0 : settings[setting] !== 0;
		}
	}

	// ---- settings ----------------------------------------------------------

	onSetting(setting, turnOn) {
		if (this.busy || !this.info) return;
		if (setting === SETTING.usbLayout) {
			const change = turnOn
				? 'The headset restarts and then appears to the computer as a microphone only, without headphones.'
				: 'The headset restarts and then appears to the computer as a headset again, with headphones.';
			if (!confirm(`${change}\n\nContinue?`)) return;
		}
		const inverted = setting === SETTING.noiseReductionBypass;
		const value = turnOn !== inverted ? 1 : 0;
		this.outcome = null;
		this.run(() => {
			this.log(`${SETTING_NAME[setting]}: ${turnOn ? 'on' : 'off'}`);
			const restarts = setting === SETTING.usbLayout && value !== this.info.layout;
			return this.change(restarts, () => this.headset.command(COMMAND.set, setting, value));
		});
	}

	onDefaults() {
		if (this.busy || !this.info) return;
		this.outcome = null;
		this.run(() => {
			this.log('Restore defaults');
			return this.change(this.info.layout !== 0, () => this.headset.command(COMMAND.defaults));
		});
	}

	/** Sends one change, then reads everything back. A change of the USB layout restarts the headset. */
	async change(restarts, send) {
		let result;
		try {
			result = await send();
		} catch (error) {
			if (!restarts || error instanceof HeadsetError) throw error;
			result = COMMAND.done;   // the headset left the bus before the answer was read
		}

		if (result === COMMAND.notSaved) {
			this.log('The headset applied the change but could not save it; it is lost at the next start.');
		} else if (result !== COMMAND.done) {
			throw new HeadsetError(`The headset refused the change: ${RESULT_TEXT[result] ?? `code ${result}`}.`);
		}

		if (restarts) {
			this.note = RESTARTING;
			this.setStatus(RESTARTING);
			this.log('The headset restarts with the other USB layout.');
			return;
		}
		await this.refresh();
	}

	// ---- firmware on offer -------------------------------------------------

	/** Reads the version list of the site. Without it only a file from the disk can be installed. */
	async loadVersions() {
		try {
			const response = await fetch(new URL(VERSION_LIST, SITE), { cache: 'no-cache' });
			if (!response.ok) throw new Error(`the site answered ${response.status}`);
			const list = await response.json();
			this.releases = list.releases.filter((r) => r.version && r.file && r.sha256 && r.size);
			this.listError = null;
			this.log(`Firmware on the site: ${this.releases.map((r) => r.version).join(', ') || 'none'}.`);
		} catch (error) {
			this.releases = [];
			this.listError = 'The firmware list could not be loaded. Check the internet connection and reload the page.';
			this.log(`ERROR: The firmware list could not be loaded (${error.message}).`);
		}
		this.showChoices();
	}

	/** Fills the version box: a file from the disk first, then the releases, newest first. The first is selected. */
	showChoices() {
		this.choices = this.releases.map((release) => ({ label: release.version, version: release.version, release }));
		if (this.local) this.choices.unshift(this.local);

		const box = this.$('.versions');
		box.replaceChildren();
		for (const choice of this.choices) box.append(new Option(choice.label));
		if (this.choices.length === 0) box.append(new Option('none'));
		box.selectedIndex = 0;

		this.showNotes();
		this.enable();
		if (this.info && !this.busy && !this.outcome) this.setStatus(this.advice());
	}

	selected() {
		return this.choices[this.$('.versions').selectedIndex] ?? null;
	}

	/** The note of the selected release. It is text from the site: shown as text, never as markup. */
	showNotes() {
		const box = this.$('.notes');
		box.replaceChildren();
		const choice = this.selected();
		const lines = choice?.release?.notes
			? [`New in ${choice.version}:`, ...choice.release.notes.split('\n')]
			: choice === null && this.listError ? [this.listError] : [];

		let list = null;
		for (const line of lines) {
			const text = line.trim();
			if (text.startsWith('- ')) {
				if (!list) {
					list = document.createElement('ul');
					box.append(list);
				}
				const item = document.createElement('li');
				item.textContent = text.slice(2);
				list.append(item);
			} else {
				list = null;
				if (text) {
					const paragraph = document.createElement('p');
					paragraph.textContent = text;
					box.append(paragraph);
				}
			}
		}
		box.hidden = box.childElementCount === 0;
	}

	/** What the user can do next, for the status line of a connected headset. */
	advice() {
		const choice = this.selected();
		if (!this.info || !choice) return 'Connected.';
		if (this.info.minor < UPDATE_MIN_MINOR) return 'Connected. This headset firmware has no update over USB.';
		return choice.version === this.info.firmware
			? 'Connected. The headset already has this firmware; you can install it again.'
			: `Connected. Click Update firmware to install ${choice.version}.`;
	}

	async onFile(file) {
		try {
			const image = parseImage(new Uint8Array(await file.arrayBuffer()));
			this.local = { label: `File: ${image.version}`, version: image.version, image };
			this.log(`Firmware file ${file.name}: ${image.version} (${image.bytes.length.toLocaleString('en-US')} bytes).`);
			this.showChoices();
		} catch (error) {
			this.fail(error);
		}
	}

	/** Fetches the update file of a release and checks it against the version list. */
	async download(release) {
		this.progress(1, 'Downloading the firmware...');
		let bytes;
		try {
			const response = await fetch(new URL(release.file, SITE), { cache: 'no-cache' });
			if (!response.ok) throw new Error(`the site answered ${response.status}`);
			bytes = new Uint8Array(await response.arrayBuffer());
		} catch (error) {
			throw new Error(`The firmware could not be downloaded (${error.message}).`);
		}

		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
		const sha256 = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
		if (bytes.length !== release.size || sha256 !== release.sha256) {
			throw new Error('The downloaded firmware is damaged. Reload the page and try again.');
		}
		const image = parseImage(bytes);
		if (image.version !== release.version) {
			throw new Error(`The file on the site holds firmware ${image.version}, not ${release.version}.`);
		}
		return image;
	}

	// ---- firmware update -----------------------------------------------------

	onUpdate() {
		if (this.busy || !this.info || !this.selected()) return;
		this.outcome = null;
		this.run(() => this.update());
	}

	progress(percent, stage) {
		this.$('.bar').value = percent;
		if (stage) {
			this.setStatus(stage);
			this.log(stage);
		}
	}

	/**
	 * Sends the image and restarts the headset. The update is complete when
	 * the headset is back in the other app slot; attach() sees that.
	 */
	async update() {
		const headset = this.headset;
		const choice = this.selected();
		const slot = this.info.slot;

		this.$('.bar').value = 0;
		let image;
		try {
			image = choice.image ?? await this.download(choice.release);
		} catch (error) {
			// Nothing was sent: the headset is untouched
			this.log(`ERROR: ${error.message}`);
			this.outcome = `Update not started. ${error.message}`;
			this.setStatus(this.outcome);
			return;
		}

		this.log(`Installing firmware ${image.version}...`);
		const start = performance.now();
		this.updating = true;
		try {
			await headset.sendImage(image.bytes, (percent, stage) => this.progress(percent, stage));
			this.log(`Firmware sent and checked in ${((performance.now() - start) / 1000).toFixed(1)} s.`);

			this.progress(96, 'Restarting the headset...');
			this.note = 'The headset is restarting with the new firmware...';
			this.pending = { slot, timer: setTimeout(() => this.onNoReturn(), RETURN_TIMEOUT_MS) };
			await this.restart(headset);
		} catch (error) {
			this.log(`ERROR: ${error.message}`);
			if (error instanceof HeadsetError) {
				// The headset is silent in update mode and leaves it only by a
				// restart. The old firmware is still the one that starts.
				this.outcome = `Update failed: ${error.message} The headset keeps its previous firmware.`;
				this.log('Restarting the headset with its previous firmware...');
				await this.restart(headset);
			} else {
				this.outcome = `Update failed: the connection to the headset was lost (${error.message}). `
					+ 'Unplug the headset, plug it in again and retry.';
			}
			this.setStatus(this.outcome);
		} finally {
			this.updating = false;
		}
	}

	async restart(headset) {
		try {
			const result = await headset.command(COMMAND.restart);
			if (result !== COMMAND.done) this.log(`Restart command: ${RESULT_TEXT[result] ?? `code ${result}`}`);
		} catch (error) {
			// Any other error: the headset left the bus before the answer was read
			if (error instanceof HeadsetError) this.log(`Restart command: ${error.message}`);
		}
	}

	onNoReturn() {
		this.pending = null;
		this.note = null;
		this.outcome = 'The headset did not come back after the restart. Unplug it and plug it in again.';
		this.log(this.outcome);
		this.setStatus(this.outcome);
	}
}

customElements.define('vekta-tool', VektaTool);
