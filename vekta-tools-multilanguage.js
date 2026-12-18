// VEKTA Lite web tool: the firmware version, the settings and the firmware
// update of the headset, over WebHID (Chrome, Edge or Opera on a desktop
// computer).
//
// Use on a page:
//   <script type="module" src=".../vekta-tools-multilanguage.js"></script>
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
// The Firmware Updates section of the VEKTA Product Portal; the text fragment keeps its heading clear of the site header
const FIRMWARE_PAGE = 'https://metadox.pro/pages/vekta-product-information-guide'
	+ '#shopify-section-template--26331793752396__featured_blog_jHRYJW:~:text=Firmware%20Updates';
const META_QUEST_GUIDE = 'https://metadox.pro/blogs/how-to-connect-and-use-the-vekta/'
	+ 'how-to-use-the-vekta-with-meta-quest-2-and-meta-quest-3';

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

// ---- texts for the user ----------------------------------------------------
// A message is a key of TEXT (at the end of this file) with the values of its {placeholders}; a value is a
// plain text or a message. The page shows a message in the chosen language; the log stays in English.

function msg(key, params = {}) {
	return { key, params };
}

/** A message, or a plain text, in one language. A key missing in that language comes in English. */
function say(lang, message) {
	if (message === null || typeof message !== 'object') return String(message);
	const text = TEXT[lang]?.[message.key] ?? TEXT.en[message.key] ?? message.key;
	return text.replace(/\{(\w+)\}/g, (all, name) =>
		(name in message.params ? say(lang, message.params[name]) : all));
}

/** An error with a message for the user: its own text is English, for the log. */
function textError(ErrorClass, message) {
	const error = new ErrorClass(say('en', message));
	error.text = message;
	return error;
}

/** The message of an error; an error of the browser has only its own text. */
const textOf = (error) => error.text ?? error.message;

const IDLE = msg('idle');
const RESTARTING = msg('restarting');
const NOT_AN_UPDATE_FILE = msg('notAnUpdateFile');

const RESULT_TEXT = {
	1: msg('resultUnknownOpcode'),
	2: msg('resultUnknownSetting'),
	3: msg('resultNotSupported'),
	4: msg('resultOutOfRange'),
	5: msg('resultNotSaved'),
};
const UPDATE_ERROR_TEXT = {
	1: msg('updateErrorTooLarge'),
	2: msg('updateErrorOtherProduct'),
	3: msg('updateErrorVersion'),
	4: msg('updateErrorFlash'),
	5: msg('updateErrorDamaged'),
};
const UPDATE_STATE_TEXT = { 0: 'idle', 1: 'erasing', 2: 'receiving', 3: 'checking', 4: 'done', 5: 'failed' };

/** The headset answered, and the answer is a refusal. Any other error is the USB link. */
class HeadsetError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const refused = (error) =>
	textError(HeadsetError, msg('refusedUpdate', { reason: UPDATE_ERROR_TEXT[error] ?? msg('errorCode', { code: error }) }));

/** Checks an update file and reads its version. Throws with a text for the user. */
function parseImage(bytes) {
	if (bytes.length < IMAGE.minSize || bytes[0] !== IMAGE.magic) throw textError(Error, NOT_AN_UPDATE_FILE);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(IMAGE.descriptionMagicAt, true) !== IMAGE.descriptionMagic) throw textError(Error, NOT_AN_UPDATE_FILE);

	const text = (offset) => {
		let length = 0;
		while (length < IMAGE.textLength && bytes[offset + length] !== 0) length++;
		return new TextDecoder('ascii').decode(bytes.subarray(offset, offset + length));
	};
	const version = text(IMAGE.version);
	const project = text(IMAGE.project);
	// The headset refuses these too, but only after it has entered update mode
	if (project !== PROJECT) throw textError(Error, msg('otherProduct', { project }));
	if (!/^v?2\./.test(version)) throw textError(Error, msg('notOverUsb', { version }));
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
			throw textError(HeadsetError, msg('reportLength', { id: report.id, length: bytes.length, size: report.size }));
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
			throw textError(HeadsetError, msg('protocol', { major, minor, own: PROTOCOL_MAJOR }));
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
		throw textError(HeadsetError, msg('noAnswer', { dropped: state[COMMAND.dropped] }));
	}

	/**
	 * Sends the image and makes it the one that starts next. The restart is
	 * left to the caller. Until the end report is sent, a stop of any kind
	 * leaves the old firmware in place. `progress(percent, stage)`: the stage
	 * is given only when a new one starts.
	 */
	async sendImage(bytes, progress) {
		progress(2, msg('preparing'));
		await this.sendUpdate(UPDATE.begin, bytes.length, bytes, 0, 0);
		await this.waitState(UPDATE_STATE.receiving);

		progress(5, msg('sending'));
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
						throw textError(HeadsetError, msg('staysAt', { written: state.written }));
					}
					offset = state.written;
				}
				progress(5 + Math.floor((87 * offset) / bytes.length));
			}
		}

		progress(94, msg('checking'));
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
				throw textError(HeadsetError, msg('blockNotWritten'));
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
		throw textError(HeadsetError, msg('stateNotReached', { state: UPDATE_STATE_TEXT[wanted] }));
	}
}

const STYLE = `
	:host { all: initial; display: block; }
	/* The language menu: above the title, at the right, in the tool's colours. It stays left to right in
	   every language, so it is always in the same place. */
	.language {
		display: flex; justify-content: flex-end; align-items: center; gap: 8px; margin: 0 0 8px; padding: 0 24px;
		font: 15px/1.45 Jost, "Segoe UI", system-ui, -apple-system, sans-serif; color: #5e6a65;
	}
	.language select {
		flex: none; padding: 5px 8px; font: inherit; font-weight: 500; color: #111;
		background: #fff; border: 1px solid #d0d9d5; border-radius: 0; cursor: pointer;
	}
	.language select:hover { border-color: #00876a; }
	.language select:focus-visible { outline: 2px solid #00876a; outline-offset: 2px; }
	/* The page title, as the site sets its page titles: Jost 500, black, 33 px and 44 px from 750 px wide */
	.title {
		box-sizing: border-box; max-width: 640px; margin: 0 auto 16px; text-align: center;
		font: 500 33px/1.3 Jost, "Segoe UI", system-ui, -apple-system, sans-serif;
		letter-spacing: 0.6px; color: #000;
	}
	@media (min-width: 750px) { .title { font-size: 44px; } }
	/* The Metadox look, the light palette of the Windows app (winapp/src/VektaLite/Ui): the signature green
	   for anything clickable, the site's light green-grey tint, flat square controls. The font is the
	   site's Jost where the page has loaded it; the tool loads no font of its own. */
	.tool {
		--green: #00bc8e; --green-hover: #1fd6a8; --green-down: #009c76;
		--accent: #00876a; --accent-hover: #ddf2eb; --accent-down: #c6e9dd;
		--surface: #fff; --tint: #eff4f2; --track: #d6e0dc; --border: #d0d9d5; --disabled: #e1e7e4;
		--text: #111; --log-text: #2e2e2e; --muted: #5e6a65;
		box-sizing: border-box; max-width: 640px; margin: 0 auto; padding: 20px 20px 18px;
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
	.notes { margin: 0 0 12px; padding: 10px 14px; background: var(--tint); border-inline-start: 3px solid var(--green); }
	.notes p { margin: 0 0 6px; font-weight: 600; }
	.notes p:last-child { margin: 0; }
	.notes ul { margin: 0; padding-inline-start: 20px; }
	.notes li { margin: 2px 0; }
	.notes summary { font-weight: 600; cursor: pointer; }
	.notes summary::marker { color: var(--accent); }
	.notes details[open] summary { margin-bottom: 6px; }
	.bar {
		display: block; width: 100%; height: 8px; margin: 2px 0 0; border: 0;
		appearance: none; -webkit-appearance: none; background: var(--track);
	}
	.bar::-webkit-progress-bar { background: var(--track); }
	.bar::-webkit-progress-value { background: var(--green); }
	.status { margin: 10px 0 16px; }
	/* The hover note of Update firmware: under the row, at its right edge. A disabled button takes no
	   pointer, so the wrapper gets the hover; the short hide delay lets the pointer reach the link. */
	.offer { position: relative; }
	.update-wrap { display: inline-flex; }
	.update-wrap button:disabled { pointer-events: none; }
	.tip {
		position: absolute; top: calc(100% + 8px); inset-inline-end: 0; z-index: 1;
		box-sizing: border-box; width: 320px; max-width: 100%; padding: 10px 14px;
		font-size: 14px; line-height: 1.45; color: var(--text); background: var(--surface);
		border: 1px solid var(--border); border-top: 3px solid var(--green);
		box-shadow: 0 4px 14px rgba(0, 0, 0, 0.12);
		visibility: hidden; opacity: 0; transition: opacity 0.15s, visibility 0s 0.25s;
	}
	.tip::before { content: ""; position: absolute; left: 0; right: 0; top: -12px; height: 12px; }
	.tip p { margin: 0; }
	.tip p + p { margin-top: 4px; }
	.tip strong { font-weight: 600; }
	.tip a { color: var(--accent); font-weight: 600; text-decoration: underline; }
	.tip a:hover { color: var(--green-down); }
	/* The hover notes of the settings: under the setting, at its left edge. The note sits beside the label,
	   not in it, so a click on its link does not change the setting. */
	.setting { position: relative; justify-self: start; }
	.setting input:disabled { pointer-events: none; }
	.setting .tip { top: calc(100% + 6px); inset-inline-end: auto; inset-inline-start: 0; width: max-content; max-width: 300px; }
	.update-wrap:hover .tip, .update-wrap:focus-within .tip, .setting:hover .tip, .setting:focus-within .tip {
		visibility: visible; opacity: 1; transition: opacity 0.15s, visibility 0s;
	}
	.section { margin: 0 0 14px; padding-top: 14px; border-top: 1px solid var(--border); }
	.heading { flex: 1; color: var(--muted); font-weight: 600; }
	.boxes { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 16px; }
	label { display: flex; align-items: center; gap: 8px; }
	label:has(input:disabled) { color: var(--muted); }
	input[type="checkbox"] { width: 16px; height: 16px; margin: 0; accent-color: var(--green); }
	.log {
		margin: 0; padding: 8px 10px; height: 160px; overflow-y: auto; white-space: pre-wrap; direction: ltr; text-align: left;
		font: 10px/1.45 Consolas, ui-monospace, Menlo, monospace; color: var(--log-text); background: var(--tint);
	}
	.unsupported { margin: 0; }
	[hidden] { display: none; }
	@media (max-width: 480px) { .boxes { grid-template-columns: 1fr; } }
`;

const MARKUP = `
	<div class="language">
		<label>Language / 言語 <select class="language-box"></select></label>
	</div>
	<div class="page">
		<h1 class="title" data-text="title"></h1>
		<div class="tool">
			<p class="unsupported" data-text="unsupported" hidden></p>
			<div class="main">
				<div class="row">
					<span class="label" data-text="headsetFirmware"></span>
					<span class="device off"></span>
					<button class="connect" type="button" data-text="connect"></button>
				</div>
				<div class="row offer">
					<span class="label" data-text="newFirmware"></span>
					<select class="versions" disabled><option data-text="loading"></option></select>
					<button class="choose" type="button" data-text="chooseFile" hidden></button>
					<div class="update-wrap">
						<button class="update primary" type="button" data-text="update"></button>
						<div class="tip" role="tooltip">
							<p><strong data-text="updateTipTitle"></strong></p>
							<p data-text="updateTip" data-link="${FIRMWARE_PAGE}" data-link-text="firmwareUpdates"></p>
						</div>
					</div>
					<input class="file" type="file" accept=".bin" hidden>
				</div>
				<div class="notes" hidden></div>
				<progress class="bar" max="100" value="0"></progress>
				<p class="status"></p>
				<div class="section">
					<div class="row">
						<span class="heading" data-text="settings"></span>
						<button class="defaults" type="button" data-text="defaults"></button>
					</div>
					<div class="boxes">
						<div class="setting">
							<label><input type="checkbox" data-setting="${SETTING.sidetone}"> <span data-text="sidetone"></span></label>
							<div class="tip" role="tooltip"><p data-text="sidetoneTip"></p></div>
						</div>
						<div class="setting">
							<label><input type="checkbox" data-setting="${SETTING.consoleMode}"> <span data-text="consoleMode"></span></label>
							<div class="tip" role="tooltip"><p data-text="consoleModeTip"></p></div>
						</div>
						<div class="setting">
							<label><input type="checkbox" data-setting="${SETTING.noiseReductionBypass}"> <span data-text="noiseReduction"></span></label>
							<div class="tip" role="tooltip"><p data-text="noiseReductionTip"></p></div>
						</div>
						<div class="setting">
							<label><input type="checkbox" data-setting="${SETTING.usbLayout}"> <span data-text="microphoneOnly"></span></label>
							<div class="tip" role="tooltip">
								<p data-text="microphoneOnlyTip" data-link="${META_QUEST_GUIDE}" data-link-text="metaQuest"></p>
							</div>
						</div>
					</div>
				</div>
				<pre class="log"></pre>
			</div>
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

/** The languages of the site, in the order of its language menu, each in its own name. */
const LANGUAGES = [
	['en', 'English'], ['de', 'Deutsch'], ['ja', '日本語'], ['es', 'Español'], ['zh-CN', '简体中文'],
	['zh-TW', '繁體中文'], ['ko', '한국어'], ['pt-BR', 'Português (Brasil)'], ['fr', 'Français'], ['fi', 'Suomi'],
	['sv', 'Svenska'], ['it', 'Italiano'], ['nl', 'Nederlands'], ['ar', 'العربية'], ['ru', 'Русский'],
];
const RIGHT_TO_LEFT = ['ar'];
const LANGUAGE_KEY = 'vekta-tool-language';   // the choice of the user, kept in the browser

/** The first of the wanted language tags that the tool has, else English. "pt" is pt-BR; "zh" is zh-CN, or zh-TW for Taiwan, Hong Kong and Macao. */
function pickLanguage(wanted) {
	for (const tag of wanted) {
		if (!tag) continue;
		const parts = tag.toLowerCase().split(/[-_]/);
		const exact = LANGUAGES.find(([code]) => code.toLowerCase() === parts.join('-'));
		if (exact) return exact[0];
		if (parts[0] === 'zh') return parts.some((part) => ['tw', 'hk', 'mo', 'hant'].includes(part)) ? 'zh-TW' : 'zh-CN';
		const same = LANGUAGES.find(([code]) => code.split('-')[0] === parts[0]);
		if (same) return same[0];
	}
	return 'en';
}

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
		this.lang = 'en';                  // the language of the page texts; the log stays in English
		this.statusMessage = IDLE;         // what the status line says, kept as a message for a change of language
		this.listed = false;               // the version box shows the list of the site, or why it has none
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

		const languageBox = this.$('.language-box');
		for (const [code, name] of LANGUAGES) languageBox.append(new Option(name, code));
		languageBox.addEventListener('change', () => {
			this.setLanguage(languageBox.value);
			try {
				localStorage.setItem(LANGUAGE_KEY, this.lang);
			} catch {
				// storage blocked: the choice lasts until the page is closed
			}
		});
		let saved = null;
		try {
			saved = localStorage.getItem(LANGUAGE_KEY);
		} catch {
			// storage blocked
		}
		// The saved choice, else the language of the page (the shop sets it), else that of the browser
		this.setLanguage(pickLanguage([saved, document.documentElement.lang, ...(navigator.languages ?? [])]));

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

	/** `message`: a message, or a plain text that has no translation (an error of the browser). */
	setStatus(message) {
		this.statusMessage = message;
		this.$('.status').textContent = this.tr(message);
	}

	fail(error) {
		this.log(`ERROR: ${error.message}`);
		this.setStatus(textOf(error));
	}

	// ---- language ------------------------------------------------------------

	/** A message in the chosen language. */
	tr(message) {
		return say(this.lang, message);
	}

	/** Shows every text of the page in a language of LANGUAGES. */
	setLanguage(lang) {
		this.lang = lang;
		this.$('.language-box').value = lang;
		const page = this.$('.page');
		page.lang = lang;
		page.dir = RIGHT_TO_LEFT.includes(lang) ? 'rtl' : 'ltr';

		for (const element of this.shadowRoot.querySelectorAll('[data-text]')) {
			const text = this.tr(msg(element.dataset.text));
			if (!element.dataset.link) {
				element.textContent = text;
				continue;
			}
			// A text with a {link}: the link goes where the language puts it
			const link = document.createElement('a');
			link.href = element.dataset.link;
			link.target = '_blank';
			link.rel = 'noopener';
			link.textContent = this.tr(msg(element.dataset.linkText));
			const [before, after = ''] = text.split('{link}');
			element.replaceChildren(before, link, after);
		}
		this.showDevice();
		this.setStatus(this.statusMessage);
		if (this.listed) this.showChoiceLabels();
		this.showNotes(true);
	}

	/** The firmware of the connected headset, or that none is connected. */
	showDevice() {
		const device = this.$('.device');
		device.textContent = this.info ? this.info.firmware : this.tr(msg('notConnected'));
		device.classList.toggle('off', !this.info);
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
				this.outcome = msg('completed', { firmware: this.info.firmware });
			} else {
				this.outcome = msg('backOnOld', { firmware: this.info.firmware });
			}
			this.log(say('en', this.outcome));
			this.setStatus(this.outcome);
		}
	}

	detach(logLine) {
		this.headset = null;
		this.info = null;
		this.log(logLine);
		this.showDevice();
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
		this.showDevice();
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
			const change = this.tr(msg(turnOn ? 'toMicrophoneOnly' : 'toHeadset'));
			if (!confirm(`${change}\n\n${this.tr(msg('continue'))}`)) return;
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
			throw textError(HeadsetError, msg('refusedChange', { reason: RESULT_TEXT[result] ?? msg('code', { code: result }) }));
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
			this.listError = msg('listError');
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
		for (const choice of this.choices) box.append(new Option());
		if (this.choices.length === 0) box.append(new Option());
		box.selectedIndex = 0;
		this.listed = true;
		this.showChoiceLabels();

		this.showNotes();
		this.enable();
		if (this.info && !this.busy && !this.outcome) this.setStatus(this.advice());
	}

	/** The texts of the version box in the chosen language; the selection stays. */
	showChoiceLabels() {
		const options = this.$('.versions').options;
		if (this.choices.length === 0) {
			options[0].textContent = this.tr(msg('none'));
			return;
		}
		this.choices.forEach((choice, index) => {
			options[index].textContent = this.tr(choice.label);
		});
	}

	selected() {
		return this.choices[this.$('.versions').selectedIndex] ?? null;
	}

	/**
	 * The note of the selected release, folded under "New in <version>" until it is clicked.
	 * It is text from the site: shown as text, never as markup.
	 */
	showNotes(keepOpen = false) {
		const box = this.$('.notes');
		const choice = this.selected();
		// The note in the chosen language when the version list has it (notes_by_language), else the English one
		const translated = choice?.release?.notes_by_language?.[this.lang];
		const notes = typeof translated === 'string' && translated ? translated : choice?.release?.notes;
		// On a change of language an open note stays open
		const open = keepOpen && (box.querySelector('details')?.open ?? false);
		box.replaceChildren();
		if (notes) {
			const details = document.createElement('details');
			details.open = open;
			const summary = document.createElement('summary');
			summary.textContent = this.tr(msg('newIn', { version: choice.version }));
			details.append(summary);
			this.addNoteLines(details, notes.split('\n'));
			box.append(details);
		} else if (choice === null && this.listError) {
			this.addNoteLines(box, [this.tr(this.listError)]);
		}
		box.hidden = box.childElementCount === 0;
	}

	/** Lines that start with "- " become a list, the others paragraphs. */
	addNoteLines(parent, lines) {
		let list = null;
		for (const line of lines) {
			const text = line.trim();
			if (text.startsWith('- ')) {
				if (!list) {
					list = document.createElement('ul');
					parent.append(list);
				}
				const item = document.createElement('li');
				item.textContent = text.slice(2);
				list.append(item);
			} else {
				list = null;
				if (text) {
					const paragraph = document.createElement('p');
					paragraph.textContent = text;
					parent.append(paragraph);
				}
			}
		}
	}

	/** What the user can do next, for the status line of a connected headset. */
	advice() {
		const choice = this.selected();
		if (!this.info || !choice) return msg('connected');
		if (this.info.minor < UPDATE_MIN_MINOR) return msg('noUsbUpdate');
		return choice.version === this.info.firmware
			? msg('sameFirmware')
			: msg('clickUpdate', { version: choice.version });
	}

	async onFile(file) {
		try {
			const image = parseImage(new Uint8Array(await file.arrayBuffer()));
			this.local = { label: msg('file', { version: image.version }), version: image.version, image };
			this.log(`Firmware file ${file.name}: ${image.version} (${image.bytes.length.toLocaleString('en-US')} bytes).`);
			this.showChoices();
		} catch (error) {
			this.fail(error);
		}
	}

	/** Fetches the update file of a release and checks it against the version list. */
	async download(release) {
		this.progress(1, msg('downloading'));
		let bytes;
		try {
			const response = await fetch(new URL(release.file, SITE), { cache: 'no-cache' });
			if (!response.ok) throw textError(Error, msg('siteAnswered', { status: response.status }));
			bytes = new Uint8Array(await response.arrayBuffer());
		} catch (error) {
			throw textError(Error, msg('notDownloaded', { error: textOf(error) }));
		}

		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
		const sha256 = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
		if (bytes.length !== release.size || sha256 !== release.sha256) {
			throw textError(Error, msg('damaged'));
		}
		const image = parseImage(bytes);
		if (image.version !== release.version) {
			throw textError(Error, msg('wrongFile', { found: image.version, wanted: release.version }));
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
			this.log(say('en', stage));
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
			this.outcome = msg('notStarted', { error: textOf(error) });
			this.setStatus(this.outcome);
			return;
		}

		this.log(`Installing firmware ${image.version}...`);
		const start = performance.now();
		this.updating = true;
		try {
			await headset.sendImage(image.bytes, (percent, stage) => this.progress(percent, stage));
			this.log(`Firmware sent and checked in ${((performance.now() - start) / 1000).toFixed(1)} s.`);

			this.progress(96, msg('restartingHeadset'));
			this.note = msg('restartingNew');
			this.pending = { slot, timer: setTimeout(() => this.onNoReturn(), RETURN_TIMEOUT_MS) };
			await this.restart(headset);
		} catch (error) {
			this.log(`ERROR: ${error.message}`);
			if (error instanceof HeadsetError) {
				// The headset is silent in update mode and leaves it only by a
				// restart. The old firmware is still the one that starts.
				this.outcome = msg('failedRefused', { error: textOf(error) });
				this.log('Restarting the headset with its previous firmware...');
				await this.restart(headset);
			} else {
				this.outcome = msg('failedLink', { error: textOf(error) });
			}
			this.setStatus(this.outcome);
		} finally {
			this.updating = false;
		}
	}

	async restart(headset) {
		try {
			const result = await headset.command(COMMAND.restart);
			if (result !== COMMAND.done) this.log(`Restart command: ${say('en', RESULT_TEXT[result] ?? msg('code', { code: result }))}`);
		} catch (error) {
			// Any other error: the headset left the bus before the answer was read
			if (error instanceof HeadsetError) this.log(`Restart command: ${error.message}`);
		}
	}

	onNoReturn() {
		this.pending = null;
		this.note = null;
		this.outcome = msg('noReturn');
		this.log(say('en', this.outcome));
		this.setStatus(this.outcome);
	}
}

// ---- translations ----------------------------------------------------------
// The texts of the page in the languages of LANGUAGES. English is complete; a key missing in another
// language falls back to it. {name} is filled in by the code; {link} is where the link of the text goes.

const TEXT = {
	en: {
		title: 'VEKTA Configuration',
		unsupported: 'This tool needs Chrome, Edge or Opera on a desktop computer. Firefox, Safari and phones cannot reach the headset.',
		headsetFirmware: 'Headset firmware',
		notConnected: 'Not connected',
		connect: 'Connect headset',
		newFirmware: 'New firmware',
		loading: 'Loading...',
		none: 'none',
		file: 'File: {version}',
		chooseFile: 'Choose file',
		update: 'Update firmware',
		updateTipTitle: 'Available from firmware v2.0.',
		updateTip: 'If your headset has an earlier version, update it to the newest version, which you can find in {link}.',
		firmwareUpdates: 'Firmware Updates',
		newIn: 'New in {version}',
		settings: 'Settings',
		defaults: 'Restore defaults',
		sidetone: 'Sidetone',
		sidetoneTip: 'Hear your own voice in the headphones while you speak.',
		consoleMode: 'Console mode',
		consoleModeTip: 'Special mode for consoles. If the console sound is too quiet, this mode raises the headphone volume.',
		noiseReduction: 'Noise reduction',
		noiseReductionTip: 'Removes background noise and breathing sounds from the microphone.',
		microphoneOnly: 'Microphone only mode (for Meta Quest)',
		microphoneOnlyTip: 'Makes VEKTA work only as a microphone, with the audio output switched off. Useful for {link}, or whenever you only need the microphone. Changing this option restarts the headset.',
		metaQuest: 'Meta Quest',
		toMicrophoneOnly: 'The headset restarts and then appears to the computer as a microphone only, without headphones.',
		toHeadset: 'The headset restarts and then appears to the computer as a headset again, with headphones.',
		continue: 'Continue?',
		idle: 'Connect the headset over USB, then click Connect headset.',
		connected: 'Connected.',
		noUsbUpdate: 'Connected. This headset firmware has no update over USB.',
		sameFirmware: 'Connected. The headset already has this firmware; you can install it again.',
		clickUpdate: 'Connected. Click Update firmware to install {version}.',
		restarting: 'The headset is restarting. If it does not come back by itself, click Connect headset and pick it again.',
		listError: 'The firmware list could not be loaded. Check the internet connection and reload the page.',
		siteAnswered: 'the site answered {status}',
		notDownloaded: 'The firmware could not be downloaded ({error}).',
		damaged: 'The downloaded firmware is damaged. Reload the page and try again.',
		wrongFile: 'The file on the site holds firmware {found}, not {wanted}.',
		notAnUpdateFile: 'This is not a VEKTA Lite update file. The name of an update file ends with "-update.bin".',
		otherProduct: 'This firmware is for another product ({project}).',
		notOverUsb: 'Firmware {version} cannot be installed over USB; only 2.x can.',
		downloading: 'Downloading the firmware...',
		preparing: 'Preparing the headset...',
		sending: 'Sending the firmware...',
		checking: 'Checking the firmware...',
		restartingHeadset: 'Restarting the headset...',
		restartingNew: 'The headset is restarting with the new firmware...',
		completed: 'Firmware update completed. The headset now runs {firmware}.',
		backOnOld: 'The headset is back on its old firmware {firmware}: the new firmware did not start.',
		noReturn: 'The headset did not come back after the restart. Unplug it and plug it in again.',
		notStarted: 'Update not started. {error}',
		failedRefused: 'Update failed: {error} The headset keeps its previous firmware.',
		failedLink: 'Update failed: the connection to the headset was lost ({error}). Unplug the headset, plug it in again and retry.',
		refusedUpdate: 'The headset refused the update: {reason}.',
		refusedChange: 'The headset refused the change: {reason}.',
		code: 'code {code}',
		errorCode: 'error {code}',
		resultUnknownOpcode: 'unknown opcode',
		resultUnknownSetting: 'unknown setting',
		resultNotSupported: 'setting not supported by this firmware',
		resultOutOfRange: 'value out of range',
		resultNotSaved: 'applied, but not saved',
		updateErrorTooLarge: 'the image is larger than the app slot',
		updateErrorOtherProduct: 'the image belongs to another product',
		updateErrorVersion: 'the image version is not allowed (only 2.x)',
		updateErrorFlash: 'flash error',
		updateErrorDamaged: 'the image is incomplete or damaged',
		reportLength: 'Report {id} is {length} bytes long, expected {size}.',
		protocol: 'The headset speaks protocol {major}.{minor}, this page speaks {own}.x.',
		noAnswer: 'The headset did not answer the command (commands it dropped so far: {dropped}).',
		staysAt: 'The headset stays at byte {written} of the firmware.',
		blockNotWritten: 'The headset does not finish writing a block.',
		stateNotReached: 'The headset did not reach the state \'{state}\'.',
	},
	de: {
		title: 'VEKTA-Konfiguration',
		unsupported: 'Dieses Tool benötigt Chrome, Edge oder Opera auf einem Desktop-Computer. Firefox, Safari und Smartphones können nicht auf das Headset zugreifen.',
		headsetFirmware: 'Headset-Firmware',
		notConnected: 'Nicht verbunden',
		connect: 'Headset verbinden',
		newFirmware: 'Neue Firmware',
		loading: 'Wird geladen...',
		none: 'keine',
		file: 'Datei: {version}',
		chooseFile: 'Datei auswählen',
		update: 'Firmware aktualisieren',
		updateTipTitle: 'Verfügbar ab Firmware v2.0.',
		updateTip: 'Wenn Ihr Headset eine ältere Version hat, aktualisieren Sie es auf die neueste Version, die Sie unter {link} finden.',
		firmwareUpdates: 'Firmware-Updates',
		newIn: 'Neu in {version}',
		settings: 'Einstellungen',
		defaults: 'Standardwerte wiederherstellen',
		sidetone: 'Sidetone',
		sidetoneTip: 'Hören Sie Ihre eigene Stimme im Kopfhörer, während Sie sprechen.',
		consoleMode: 'Konsolenmodus',
		consoleModeTip: 'Spezieller Modus für Konsolen. Wenn der Ton der Konsole zu leise ist, erhöht dieser Modus die Lautstärke des Kopfhörers.',
		noiseReduction: 'Rauschunterdrückung',
		noiseReductionTip: 'Entfernt Hintergrundgeräusche und Atemgeräusche aus dem Mikrofon.',
		microphoneOnly: 'Nur-Mikrofon-Modus (für Meta Quest)',
		microphoneOnlyTip: 'VEKTA arbeitet nur als Mikrofon, die Audioausgabe ist ausgeschaltet. Nützlich für {link} oder immer dann, wenn Sie nur das Mikrofon brauchen. Eine Änderung dieser Option startet das Headset neu.',
		toMicrophoneOnly: 'Das Headset startet neu und erscheint dem Computer dann nur als Mikrofon, ohne Kopfhörer.',
		toHeadset: 'Das Headset startet neu und erscheint dem Computer dann wieder als Headset, mit Kopfhörer.',
		continue: 'Fortfahren?',
		idle: 'Schließen Sie das Headset über USB an und klicken Sie dann auf „Headset verbinden“.',
		connected: 'Verbunden.',
		noUsbUpdate: 'Verbunden. Diese Headset-Firmware kann nicht über USB aktualisiert werden.',
		sameFirmware: 'Verbunden. Das Headset hat diese Firmware bereits; Sie können sie erneut installieren.',
		clickUpdate: 'Verbunden. Klicken Sie auf „Firmware aktualisieren“, um {version} zu installieren.',
		restarting: 'Das Headset startet neu. Wenn es nicht von selbst zurückkommt, klicken Sie auf „Headset verbinden“ und wählen Sie es erneut aus.',
		listError: 'Die Firmware-Liste konnte nicht geladen werden. Prüfen Sie die Internetverbindung und laden Sie die Seite neu.',
		siteAnswered: 'die Website antwortete mit {status}',
		notDownloaded: 'Die Firmware konnte nicht heruntergeladen werden ({error}).',
		damaged: 'Die heruntergeladene Firmware ist beschädigt. Laden Sie die Seite neu und versuchen Sie es erneut.',
		wrongFile: 'Die Datei auf der Website enthält Firmware {found}, nicht {wanted}.',
		notAnUpdateFile: 'Dies ist keine VEKTA Lite-Updatedatei. Der Name einer Updatedatei endet auf „-update.bin“.',
		otherProduct: 'Diese Firmware ist für ein anderes Produkt ({project}).',
		notOverUsb: 'Firmware {version} kann nicht über USB installiert werden, nur 2.x.',
		downloading: 'Firmware wird heruntergeladen...',
		preparing: 'Headset wird vorbereitet...',
		sending: 'Firmware wird gesendet...',
		checking: 'Firmware wird geprüft...',
		restartingHeadset: 'Headset wird neu gestartet...',
		restartingNew: 'Das Headset startet mit der neuen Firmware neu...',
		completed: 'Firmware-Update abgeschlossen. Auf dem Headset läuft jetzt {firmware}.',
		backOnOld: 'Das Headset ist wieder auf seiner alten Firmware {firmware}: Die neue Firmware ist nicht gestartet.',
		noReturn: 'Das Headset ist nach dem Neustart nicht zurückgekommen. Ziehen Sie es ab und schließen Sie es wieder an.',
		notStarted: 'Update nicht gestartet. {error}',
		failedRefused: 'Update fehlgeschlagen: {error} Das Headset behält seine bisherige Firmware.',
		failedLink: 'Update fehlgeschlagen: Die Verbindung zum Headset wurde unterbrochen ({error}). Ziehen Sie das Headset ab, schließen Sie es wieder an und versuchen Sie es erneut.',
		refusedUpdate: 'Das Headset hat das Update abgelehnt: {reason}.',
		refusedChange: 'Das Headset hat die Änderung abgelehnt: {reason}.',
		code: 'Code {code}',
		errorCode: 'Fehler {code}',
		resultUnknownOpcode: 'unbekannter Befehl',
		resultUnknownSetting: 'unbekannte Einstellung',
		resultNotSupported: 'Einstellung wird von dieser Firmware nicht unterstützt',
		resultOutOfRange: 'Wert außerhalb des zulässigen Bereichs',
		resultNotSaved: 'übernommen, aber nicht gespeichert',
		updateErrorTooLarge: 'das Image ist größer als der App-Speicherplatz',
		updateErrorOtherProduct: 'das Image gehört zu einem anderen Produkt',
		updateErrorVersion: 'die Image-Version ist nicht zulässig (nur 2.x)',
		updateErrorFlash: 'Flash-Fehler',
		updateErrorDamaged: 'das Image ist unvollständig oder beschädigt',
		reportLength: 'Report {id} ist {length} Bytes lang, erwartet waren {size}.',
		protocol: 'Das Headset verwendet Protokoll {major}.{minor}, diese Seite verwendet {own}.x.',
		noAnswer: 'Das Headset hat nicht auf den Befehl geantwortet (bisher verworfene Befehle: {dropped}).',
		staysAt: 'Das Headset bleibt bei Byte {written} der Firmware stehen.',
		blockNotWritten: 'Das Headset schließt das Schreiben eines Blocks nicht ab.',
		stateNotReached: 'Das Headset hat den Zustand „{state}“ nicht erreicht.',
	},
	ja: {
		title: 'VEKTA 設定',
		unsupported: 'このツールには、デスクトップパソコンの Chrome、Edge、または Opera が必要です。Firefox、Safari、スマートフォンからはヘッドセットに接続できません。',
		headsetFirmware: 'ヘッドセットのファームウェア',
		notConnected: '未接続',
		connect: 'ヘッドセットを接続',
		newFirmware: '新しいファームウェア',
		loading: '読み込み中...',
		none: 'なし',
		file: 'ファイル: {version}',
		chooseFile: 'ファイルを選択',
		update: 'ファームウェアを更新',
		updateTipTitle: 'ファームウェア v2.0 以降で利用できます。',
		updateTip: 'ヘッドセットのバージョンがそれより古い場合は、{link} にある最新バージョンに更新してください。',
		firmwareUpdates: 'ファームウェアアップデート',
		newIn: '{version} の新機能',
		settings: '設定',
		defaults: 'デフォルトに戻す',
		sidetone: 'サイドトーン',
		sidetoneTip: '話している間、自分の声をヘッドホンで聞くことができます。',
		consoleMode: 'コンソールモード',
		consoleModeTip: 'ゲーム機向けの特別なモードです。ゲーム機の音が小さすぎる場合、このモードでヘッドホンの音量が上がります。',
		noiseReduction: 'ノイズリダクション',
		noiseReductionTip: 'マイクから背景ノイズと呼吸音を取り除きます。',
		microphoneOnly: 'マイクのみモード（Meta Quest 用）',
		microphoneOnlyTip: 'VEKTA をマイク専用にし、音声出力をオフにします。{link} を使うときや、マイクだけが必要なときに便利です。このオプションを変更すると、ヘッドセットが再起動します。',
		toMicrophoneOnly: 'ヘッドセットが再起動し、その後パソコンからはヘッドホンなしのマイクとしてのみ認識されます。',
		toHeadset: 'ヘッドセットが再起動し、その後パソコンからは再びヘッドホン付きのヘッドセットとして認識されます。',
		continue: '続行しますか？',
		idle: 'ヘッドセットを USB で接続してから、「ヘッドセットを接続」をクリックしてください。',
		connected: '接続しました。',
		noUsbUpdate: '接続しました。このヘッドセットのファームウェアは USB で更新できません。',
		sameFirmware: '接続しました。ヘッドセットにはすでにこのファームウェアが入っています。再インストールすることもできます。',
		clickUpdate: '接続しました。「ファームウェアを更新」をクリックして {version} をインストールしてください。',
		restarting: 'ヘッドセットを再起動しています。自動的に再接続されない場合は、「ヘッドセットを接続」をクリックして、もう一度選択してください。',
		listError: 'ファームウェアの一覧を読み込めませんでした。インターネット接続を確認して、ページを再読み込みしてください。',
		siteAnswered: 'サイトの応答: {status}',
		notDownloaded: 'ファームウェアをダウンロードできませんでした（{error}）。',
		damaged: 'ダウンロードしたファームウェアが破損しています。ページを再読み込みして、もう一度お試しください。',
		wrongFile: 'サイト上のファイルのファームウェアは {found} で、{wanted} ではありません。',
		notAnUpdateFile: 'これは VEKTA Lite の更新ファイルではありません。更新ファイルの名前は「-update.bin」で終わります。',
		otherProduct: 'このファームウェアは別の製品（{project}）用です。',
		notOverUsb: 'ファームウェア {version} は USB でインストールできません。USB でインストールできるのは 2.x のみです。',
		downloading: 'ファームウェアをダウンロードしています...',
		preparing: 'ヘッドセットを準備しています...',
		sending: 'ファームウェアを送信しています...',
		checking: 'ファームウェアを確認しています...',
		restartingHeadset: 'ヘッドセットを再起動しています...',
		restartingNew: '新しいファームウェアでヘッドセットを再起動しています...',
		completed: 'ファームウェアの更新が完了しました。ヘッドセットは現在 {firmware} で動作しています。',
		backOnOld: 'ヘッドセットは以前のファームウェア {firmware} に戻りました。新しいファームウェアは起動しませんでした。',
		noReturn: '再起動後、ヘッドセットが再接続されませんでした。ヘッドセットを抜いて、もう一度差し込んでください。',
		notStarted: '更新は開始されませんでした。{error}',
		failedRefused: '更新に失敗しました: {error} ヘッドセットは以前のファームウェアのままです。',
		failedLink: '更新に失敗しました: ヘッドセットとの接続が切れました（{error}）。ヘッドセットを抜いてもう一度差し込み、再試行してください。',
		refusedUpdate: 'ヘッドセットが更新を拒否しました: {reason}。',
		refusedChange: 'ヘッドセットが変更を拒否しました: {reason}。',
		code: 'コード {code}',
		errorCode: 'エラー {code}',
		resultUnknownOpcode: '不明なコマンド',
		resultUnknownSetting: '不明な設定',
		resultNotSupported: 'このファームウェアでは対応していない設定',
		resultOutOfRange: '値が範囲外',
		resultNotSaved: '適用されたが保存されていない',
		updateErrorTooLarge: 'イメージがアプリ領域より大きい',
		updateErrorOtherProduct: 'イメージが別の製品用',
		updateErrorVersion: 'イメージのバージョンが許可されていない（2.x のみ）',
		updateErrorFlash: 'フラッシュエラー',
		updateErrorDamaged: 'イメージが不完全または破損している',
		reportLength: 'レポート {id} の長さは {length} バイトですが、{size} バイトが必要です。',
		protocol: 'ヘッドセットのプロトコルは {major}.{minor} ですが、このページのプロトコルは {own}.x です。',
		noAnswer: 'ヘッドセットがコマンドに応答しませんでした（これまでに破棄されたコマンド: {dropped}）。',
		staysAt: 'ヘッドセットがファームウェアの {written} バイト目で止まっています。',
		blockNotWritten: 'ヘッドセットがブロックの書き込みを完了しません。',
		stateNotReached: 'ヘッドセットが「{state}」の状態になりませんでした。',
	},
	es: {
		title: 'Configuración de VEKTA',
		unsupported: 'Esta herramienta necesita Chrome, Edge u Opera en un ordenador de escritorio. Firefox, Safari y los móviles no pueden acceder a los auriculares.',
		headsetFirmware: 'Firmware de los auriculares',
		notConnected: 'No conectados',
		connect: 'Conectar auriculares',
		newFirmware: 'Nuevo firmware',
		loading: 'Cargando...',
		none: 'ninguno',
		file: 'Archivo: {version}',
		chooseFile: 'Elegir archivo',
		update: 'Actualizar firmware',
		updateTipTitle: 'Disponible a partir del firmware v2.0.',
		updateTip: 'Si tus auriculares tienen una versión anterior, actualízalos a la versión más reciente, que encontrarás en {link}.',
		firmwareUpdates: 'Actualizaciones de firmware',
		newIn: 'Novedades de {version}',
		settings: 'Ajustes',
		defaults: 'Restablecer valores predeterminados',
		sidetone: 'Sidetone',
		sidetoneTip: 'Escucha tu propia voz en los auriculares mientras hablas.',
		consoleMode: 'Modo consola',
		consoleModeTip: 'Modo especial para consolas. Si el sonido de la consola se oye muy bajo, este modo sube el volumen de los auriculares.',
		noiseReduction: 'Reducción de ruido',
		noiseReductionTip: 'Elimina del micrófono el ruido de fondo y el sonido de la respiración.',
		microphoneOnly: 'Modo solo micrófono (para Meta Quest)',
		microphoneOnlyTip: 'Hace que VEKTA funcione solo como micrófono, con la salida de audio desactivada. Útil para {link} o siempre que solo necesites el micrófono. Cambiar esta opción reinicia los auriculares.',
		toMicrophoneOnly: 'Los auriculares se reinician y después el ordenador los ve solo como micrófono, sin salida de sonido.',
		toHeadset: 'Los auriculares se reinician y después el ordenador vuelve a verlos como auriculares, con salida de sonido.',
		continue: '¿Continuar?',
		idle: 'Conecta los auriculares por USB y haz clic en «Conectar auriculares».',
		connected: 'Conectados.',
		noUsbUpdate: 'Conectados. Este firmware de los auriculares no se puede actualizar por USB.',
		sameFirmware: 'Conectados. Los auriculares ya tienen este firmware; puedes instalarlo de nuevo.',
		clickUpdate: 'Conectados. Haz clic en «Actualizar firmware» para instalar {version}.',
		restarting: 'Los auriculares se están reiniciando. Si no vuelven a conectarse solos, haz clic en «Conectar auriculares» y elígelos de nuevo.',
		listError: 'No se ha podido cargar la lista de firmware. Comprueba la conexión a internet y vuelve a cargar la página.',
		siteAnswered: 'el sitio respondió {status}',
		notDownloaded: 'No se ha podido descargar el firmware ({error}).',
		damaged: 'El firmware descargado está dañado. Vuelve a cargar la página e inténtalo de nuevo.',
		wrongFile: 'El archivo del sitio contiene el firmware {found}, no {wanted}.',
		notAnUpdateFile: 'Este no es un archivo de actualización de VEKTA Lite. El nombre de un archivo de actualización termina en «-update.bin».',
		otherProduct: 'Este firmware es para otro producto ({project}).',
		notOverUsb: 'El firmware {version} no se puede instalar por USB; solo el 2.x.',
		downloading: 'Descargando el firmware...',
		preparing: 'Preparando los auriculares...',
		sending: 'Enviando el firmware...',
		checking: 'Comprobando el firmware...',
		restartingHeadset: 'Reiniciando los auriculares...',
		restartingNew: 'Los auriculares se están reiniciando con el nuevo firmware...',
		completed: 'Actualización de firmware completada. Los auriculares ya funcionan con {firmware}.',
		backOnOld: 'Los auriculares han vuelto a su firmware anterior {firmware}: el nuevo firmware no se ha iniciado.',
		noReturn: 'Los auriculares no han vuelto después del reinicio. Desconéctalos y vuelve a conectarlos.',
		notStarted: 'La actualización no se ha iniciado. {error}',
		failedRefused: 'La actualización ha fallado: {error} Los auriculares conservan su firmware anterior.',
		failedLink: 'La actualización ha fallado: se ha perdido la conexión con los auriculares ({error}). Desconéctalos, vuelve a conectarlos e inténtalo de nuevo.',
		refusedUpdate: 'Los auriculares han rechazado la actualización: {reason}.',
		refusedChange: 'Los auriculares han rechazado el cambio: {reason}.',
		code: 'código {code}',
		errorCode: 'error {code}',
		resultUnknownOpcode: 'comando desconocido',
		resultUnknownSetting: 'ajuste desconocido',
		resultNotSupported: 'ajuste no compatible con este firmware',
		resultOutOfRange: 'valor fuera de rango',
		resultNotSaved: 'aplicado, pero no guardado',
		updateErrorTooLarge: 'la imagen es mayor que el espacio de la aplicación',
		updateErrorOtherProduct: 'la imagen es de otro producto',
		updateErrorVersion: 'la versión de la imagen no está permitida (solo 2.x)',
		updateErrorFlash: 'error de la memoria flash',
		updateErrorDamaged: 'la imagen está incompleta o dañada',
		reportLength: 'El informe {id} tiene {length} bytes; se esperaban {size}.',
		protocol: 'Los auriculares usan el protocolo {major}.{minor} y esta página usa el {own}.x.',
		noAnswer: 'Los auriculares no han respondido al comando (comandos descartados hasta ahora: {dropped}).',
		staysAt: 'Los auriculares se quedan en el byte {written} del firmware.',
		blockNotWritten: 'Los auriculares no terminan de escribir un bloque.',
		stateNotReached: 'Los auriculares no han llegado al estado «{state}».',
	},
	'zh-CN': {
		title: 'VEKTA 配置',
		unsupported: '此工具需要在台式电脑上使用 Chrome、Edge 或 Opera。Firefox、Safari 和手机无法连接耳机。',
		headsetFirmware: '耳机固件',
		notConnected: '未连接',
		connect: '连接耳机',
		newFirmware: '新固件',
		loading: '正在加载...',
		none: '无',
		file: '文件：{version}',
		chooseFile: '选择文件',
		update: '更新固件',
		updateTipTitle: '适用于固件 v2.0 及以上版本。',
		updateTip: '如果您的耳机是更早的版本，请将其更新到最新版本，最新版本可在{link}中找到。',
		firmwareUpdates: '固件更新',
		newIn: '{version} 新功能',
		settings: '设置',
		defaults: '恢复默认设置',
		sidetone: '侧音',
		sidetoneTip: '说话时可在耳机中听到自己的声音。',
		consoleMode: '主机模式',
		consoleModeTip: '专为游戏主机设计的模式。如果主机的声音太小，此模式会提高耳机音量。',
		noiseReduction: '降噪',
		noiseReductionTip: '去除麦克风中的背景噪音和呼吸声。',
		microphoneOnly: '仅麦克风模式（适用于 Meta Quest）',
		microphoneOnlyTip: '让 VEKTA 仅作为麦克风使用，并关闭音频输出。适用于 {link}，或任何只需要麦克风的场合。更改此选项会重启耳机。',
		toMicrophoneOnly: '耳机将重启，之后电脑只会将其识别为麦克风，没有音频输出。',
		toHeadset: '耳机将重启，之后电脑会再次将其识别为耳机，并恢复音频输出。',
		continue: '是否继续？',
		idle: '请通过 USB 连接耳机，然后点击“连接耳机”。',
		connected: '已连接。',
		noUsbUpdate: '已连接。此耳机固件不支持通过 USB 更新。',
		sameFirmware: '已连接。耳机已安装此固件；您可以重新安装。',
		clickUpdate: '已连接。点击“更新固件”以安装 {version}。',
		restarting: '耳机正在重启。如果它没有自动重新连接，请点击“连接耳机”并再次选择它。',
		listError: '无法加载固件列表。请检查网络连接并重新加载页面。',
		siteAnswered: '网站返回 {status}',
		notDownloaded: '无法下载固件（{error}）。',
		damaged: '下载的固件已损坏。请重新加载页面后重试。',
		wrongFile: '网站上的文件包含固件 {found}，而不是 {wanted}。',
		notAnUpdateFile: '这不是 VEKTA Lite 更新文件。更新文件的名称以“-update.bin”结尾。',
		otherProduct: '此固件适用于其他产品（{project}）。',
		notOverUsb: '固件 {version} 无法通过 USB 安装；只能安装 2.x。',
		downloading: '正在下载固件...',
		preparing: '正在准备耳机...',
		sending: '正在发送固件...',
		checking: '正在检查固件...',
		restartingHeadset: '正在重启耳机...',
		restartingNew: '耳机正在使用新固件重启...',
		completed: '固件更新完成。耳机现在运行 {firmware}。',
		backOnOld: '耳机已恢复到旧固件 {firmware}：新固件未能启动。',
		noReturn: '耳机重启后没有重新连接。请拔下耳机后重新插入。',
		notStarted: '更新未开始。{error}',
		failedRefused: '更新失败：{error} 耳机保留之前的固件。',
		failedLink: '更新失败：与耳机的连接已断开（{error}）。请拔下耳机，重新插入后重试。',
		refusedUpdate: '耳机拒绝了更新：{reason}。',
		refusedChange: '耳机拒绝了更改：{reason}。',
		code: '代码 {code}',
		errorCode: '错误 {code}',
		resultUnknownOpcode: '未知命令',
		resultUnknownSetting: '未知设置',
		resultNotSupported: '此固件不支持该设置',
		resultOutOfRange: '数值超出范围',
		resultNotSaved: '已应用，但未保存',
		updateErrorTooLarge: '映像大于应用分区',
		updateErrorOtherProduct: '映像属于其他产品',
		updateErrorVersion: '不允许此映像版本（仅限 2.x）',
		updateErrorFlash: '闪存错误',
		updateErrorDamaged: '映像不完整或已损坏',
		reportLength: '报告 {id} 长度为 {length} 字节，应为 {size} 字节。',
		protocol: '耳机使用协议 {major}.{minor}，此页面使用协议 {own}.x。',
		noAnswer: '耳机未响应命令（目前已丢弃的命令：{dropped}）。',
		staysAt: '耳机停留在固件的第 {written} 字节。',
		blockNotWritten: '耳机未能完成数据块的写入。',
		stateNotReached: '耳机未进入“{state}”状态。',
	},
	'zh-TW': {
		title: 'VEKTA 設定',
		unsupported: '此工具需要在桌上型電腦上使用 Chrome、Edge 或 Opera。Firefox、Safari 和手機無法連接耳機。',
		headsetFirmware: '耳機韌體',
		notConnected: '未連接',
		connect: '連接耳機',
		newFirmware: '新韌體',
		loading: '載入中...',
		none: '無',
		file: '檔案：{version}',
		chooseFile: '選擇檔案',
		update: '更新韌體',
		updateTipTitle: '適用於韌體 v2.0 以上版本。',
		updateTip: '如果您的耳機是較舊的版本，請將其更新至最新版本，最新版本可在{link}中找到。',
		firmwareUpdates: '韌體更新',
		newIn: '{version} 新功能',
		settings: '設定',
		defaults: '還原預設值',
		sidetone: '側音',
		sidetoneTip: '說話時可在耳機中聽到自己的聲音。',
		consoleMode: '主機模式',
		consoleModeTip: '專為遊戲主機設計的模式。如果主機的聲音太小，此模式會提高耳機音量。',
		noiseReduction: '降噪',
		noiseReductionTip: '去除麥克風中的背景噪音和呼吸聲。',
		microphoneOnly: '僅麥克風模式（適用於 Meta Quest）',
		microphoneOnlyTip: '讓 VEKTA 僅作為麥克風使用，並關閉音訊輸出。適用於 {link}，或任何只需要麥克風的情況。變更此選項會重新啟動耳機。',
		toMicrophoneOnly: '耳機將重新啟動，之後電腦只會將其辨識為麥克風，沒有音訊輸出。',
		toHeadset: '耳機將重新啟動，之後電腦會再次將其辨識為耳機，並恢復音訊輸出。',
		continue: '是否繼續？',
		idle: '請透過 USB 連接耳機，然後按一下「連接耳機」。',
		connected: '已連接。',
		noUsbUpdate: '已連接。此耳機韌體不支援透過 USB 更新。',
		sameFirmware: '已連接。耳機已安裝此韌體；您可以重新安裝。',
		clickUpdate: '已連接。按一下「更新韌體」以安裝 {version}。',
		restarting: '耳機正在重新啟動。如果沒有自動重新連接，請按一下「連接耳機」並再次選擇它。',
		listError: '無法載入韌體清單。請檢查網路連線並重新載入頁面。',
		siteAnswered: '網站回應 {status}',
		notDownloaded: '無法下載韌體（{error}）。',
		damaged: '下載的韌體已損毀。請重新載入頁面後再試一次。',
		wrongFile: '網站上的檔案包含韌體 {found}，而不是 {wanted}。',
		notAnUpdateFile: '這不是 VEKTA Lite 更新檔。更新檔的名稱以「-update.bin」結尾。',
		otherProduct: '此韌體適用於其他產品（{project}）。',
		notOverUsb: '韌體 {version} 無法透過 USB 安裝；只能安裝 2.x。',
		downloading: '正在下載韌體...',
		preparing: '正在準備耳機...',
		sending: '正在傳送韌體...',
		checking: '正在檢查韌體...',
		restartingHeadset: '正在重新啟動耳機...',
		restartingNew: '耳機正在以新韌體重新啟動...',
		completed: '韌體更新完成。耳機現在執行 {firmware}。',
		backOnOld: '耳機已回到舊韌體 {firmware}：新韌體未能啟動。',
		noReturn: '耳機重新啟動後沒有重新連接。請拔下耳機後重新插入。',
		notStarted: '更新未開始。{error}',
		failedRefused: '更新失敗：{error} 耳機保留先前的韌體。',
		failedLink: '更新失敗：與耳機的連線已中斷（{error}）。請拔下耳機，重新插入後再試一次。',
		refusedUpdate: '耳機拒絕了更新：{reason}。',
		refusedChange: '耳機拒絕了變更：{reason}。',
		code: '代碼 {code}',
		errorCode: '錯誤 {code}',
		resultUnknownOpcode: '未知的指令',
		resultUnknownSetting: '未知的設定',
		resultNotSupported: '此韌體不支援該設定',
		resultOutOfRange: '數值超出範圍',
		resultNotSaved: '已套用，但未儲存',
		updateErrorTooLarge: '映像檔大於應用程式分區',
		updateErrorOtherProduct: '映像檔屬於其他產品',
		updateErrorVersion: '不允許此映像檔版本（僅限 2.x）',
		updateErrorFlash: '快閃記憶體錯誤',
		updateErrorDamaged: '映像檔不完整或已損毀',
		reportLength: '報告 {id} 長度為 {length} 位元組，應為 {size} 位元組。',
		protocol: '耳機使用協定 {major}.{minor}，此頁面使用協定 {own}.x。',
		noAnswer: '耳機未回應指令（目前已捨棄的指令：{dropped}）。',
		staysAt: '耳機停留在韌體的第 {written} 位元組。',
		blockNotWritten: '耳機未能完成資料區塊的寫入。',
		stateNotReached: '耳機未進入「{state}」狀態。',
	},
	ko: {
		title: 'VEKTA 설정',
		unsupported: '이 도구는 데스크톱 컴퓨터의 Chrome, Edge 또는 Opera가 필요합니다. Firefox, Safari 및 휴대폰에서는 헤드셋에 연결할 수 없습니다.',
		headsetFirmware: '헤드셋 펌웨어',
		notConnected: '연결되지 않음',
		connect: '헤드셋 연결',
		newFirmware: '새 펌웨어',
		loading: '불러오는 중...',
		none: '없음',
		file: '파일: {version}',
		chooseFile: '파일 선택',
		update: '펌웨어 업데이트',
		updateTipTitle: '펌웨어 v2.0부터 사용할 수 있습니다.',
		updateTip: '헤드셋이 이전 버전이면 {link}에서 찾을 수 있는 최신 버전으로 업데이트하세요.',
		firmwareUpdates: '펌웨어 업데이트 섹션',
		newIn: '{version}의 새로운 기능',
		settings: '설정',
		defaults: '기본값 복원',
		sidetone: '사이드톤',
		sidetoneTip: '말하는 동안 헤드폰으로 자신의 목소리를 들을 수 있습니다.',
		consoleMode: '콘솔 모드',
		consoleModeTip: '콘솔용 특수 모드입니다. 콘솔 소리가 너무 작으면 이 모드가 헤드폰 볼륨을 높입니다.',
		noiseReduction: '노이즈 감소',
		noiseReductionTip: '마이크에서 배경 소음과 숨소리를 제거합니다.',
		microphoneOnly: '마이크 전용 모드 (Meta Quest용)',
		microphoneOnlyTip: 'VEKTA를 마이크로만 작동하게 하고 오디오 출력을 끕니다. {link} 또는 마이크만 필요할 때 유용합니다. 이 옵션을 변경하면 헤드셋이 다시 시작됩니다.',
		toMicrophoneOnly: '헤드셋이 다시 시작된 후 컴퓨터에서 헤드폰 없이 마이크로만 인식됩니다.',
		toHeadset: '헤드셋이 다시 시작된 후 컴퓨터에서 다시 헤드폰이 있는 헤드셋으로 인식됩니다.',
		continue: '계속하시겠습니까?',
		idle: 'USB로 헤드셋을 연결한 다음 "헤드셋 연결"을 클릭하세요.',
		connected: '연결되었습니다.',
		noUsbUpdate: '연결되었습니다. 이 헤드셋 펌웨어는 USB로 업데이트할 수 없습니다.',
		sameFirmware: '연결되었습니다. 헤드셋에 이미 이 펌웨어가 설치되어 있습니다. 다시 설치할 수도 있습니다.',
		clickUpdate: '연결되었습니다. {version}을(를) 설치하려면 "펌웨어 업데이트"를 클릭하세요.',
		restarting: '헤드셋이 다시 시작되고 있습니다. 자동으로 다시 연결되지 않으면 "헤드셋 연결"을 클릭하고 헤드셋을 다시 선택하세요.',
		listError: '펌웨어 목록을 불러올 수 없습니다. 인터넷 연결을 확인하고 페이지를 새로 고치세요.',
		siteAnswered: '사이트 응답 {status}',
		notDownloaded: '펌웨어를 다운로드할 수 없습니다 ({error}).',
		damaged: '다운로드한 펌웨어가 손상되었습니다. 페이지를 새로 고친 후 다시 시도하세요.',
		wrongFile: '사이트의 파일에 있는 펌웨어는 {wanted}이(가) 아니라 {found}입니다.',
		notAnUpdateFile: 'VEKTA Lite 업데이트 파일이 아닙니다. 업데이트 파일의 이름은 "-update.bin"으로 끝납니다.',
		otherProduct: '이 펌웨어는 다른 제품({project})용입니다.',
		notOverUsb: '펌웨어 {version}은(는) USB로 설치할 수 없습니다. 2.x만 설치할 수 있습니다.',
		downloading: '펌웨어를 다운로드하는 중...',
		preparing: '헤드셋을 준비하는 중...',
		sending: '펌웨어를 전송하는 중...',
		checking: '펌웨어를 확인하는 중...',
		restartingHeadset: '헤드셋을 다시 시작하는 중...',
		restartingNew: '헤드셋이 새 펌웨어로 다시 시작되고 있습니다...',
		completed: '펌웨어 업데이트가 완료되었습니다. 헤드셋이 이제 {firmware}(으)로 작동합니다.',
		backOnOld: '헤드셋이 이전 펌웨어 {firmware}(으)로 돌아왔습니다. 새 펌웨어가 시작되지 않았습니다.',
		noReturn: '다시 시작한 후 헤드셋이 연결되지 않았습니다. 헤드셋을 뽑았다가 다시 꽂으세요.',
		notStarted: '업데이트가 시작되지 않았습니다. {error}',
		failedRefused: '업데이트 실패: {error} 헤드셋은 이전 펌웨어를 유지합니다.',
		failedLink: '업데이트 실패: 헤드셋과의 연결이 끊어졌습니다 ({error}). 헤드셋을 뽑았다가 다시 꽂은 후 다시 시도하세요.',
		refusedUpdate: '헤드셋이 업데이트를 거부했습니다: {reason}.',
		refusedChange: '헤드셋이 변경을 거부했습니다: {reason}.',
		code: '코드 {code}',
		errorCode: '오류 {code}',
		resultUnknownOpcode: '알 수 없는 명령',
		resultUnknownSetting: '알 수 없는 설정',
		resultNotSupported: '이 펌웨어에서 지원하지 않는 설정',
		resultOutOfRange: '값이 범위를 벗어남',
		resultNotSaved: '적용되었지만 저장되지 않음',
		updateErrorTooLarge: '이미지가 앱 슬롯보다 큼',
		updateErrorOtherProduct: '이미지가 다른 제품용임',
		updateErrorVersion: '허용되지 않는 이미지 버전 (2.x만 가능)',
		updateErrorFlash: '플래시 오류',
		updateErrorDamaged: '이미지가 불완전하거나 손상됨',
		reportLength: '보고서 {id}의 길이가 {length}바이트입니다. 예상 길이는 {size}바이트입니다.',
		protocol: '헤드셋은 프로토콜 {major}.{minor}을(를) 사용하고, 이 페이지는 {own}.x을(를) 사용합니다.',
		noAnswer: '헤드셋이 명령에 응답하지 않았습니다 (지금까지 무시된 명령: {dropped}).',
		staysAt: '헤드셋이 펌웨어의 {written}바이트에서 멈춰 있습니다.',
		blockNotWritten: '헤드셋이 블록 쓰기를 완료하지 않습니다.',
		stateNotReached: '헤드셋이 "{state}" 상태에 도달하지 않았습니다.',
	},
	'pt-BR': {
		title: 'Configuração do VEKTA',
		unsupported: 'Esta ferramenta precisa do Chrome, Edge ou Opera em um computador desktop. Firefox, Safari e celulares não conseguem acessar o headset.',
		headsetFirmware: 'Firmware do headset',
		notConnected: 'Não conectado',
		connect: 'Conectar headset',
		newFirmware: 'Novo firmware',
		loading: 'Carregando...',
		none: 'nenhum',
		file: 'Arquivo: {version}',
		chooseFile: 'Escolher arquivo',
		update: 'Atualizar firmware',
		updateTipTitle: 'Disponível a partir do firmware v2.0.',
		updateTip: 'Se o seu headset tiver uma versão anterior, atualize-o para a versão mais recente, que você encontra em {link}.',
		firmwareUpdates: 'Atualizações de firmware',
		newIn: 'Novidades da {version}',
		settings: 'Configurações',
		defaults: 'Restaurar padrões',
		sidetone: 'Sidetone',
		sidetoneTip: 'Ouça sua própria voz nos fones enquanto fala.',
		consoleMode: 'Modo console',
		consoleModeTip: 'Modo especial para consoles. Se o som do console estiver muito baixo, este modo aumenta o volume dos fones.',
		noiseReduction: 'Redução de ruído',
		noiseReductionTip: 'Remove do microfone o ruído de fundo e o som da respiração.',
		microphoneOnly: 'Modo somente microfone (para Meta Quest)',
		microphoneOnlyTip: 'Faz o VEKTA funcionar somente como microfone, com a saída de áudio desligada. Útil para {link} ou sempre que você precisar apenas do microfone. Alterar esta opção reinicia o headset.',
		toMicrophoneOnly: 'O headset reinicia e depois aparece para o computador somente como microfone, sem fones.',
		toHeadset: 'O headset reinicia e depois aparece para o computador novamente como headset, com fones.',
		continue: 'Continuar?',
		idle: 'Conecte o headset via USB e clique em "Conectar headset".',
		connected: 'Conectado.',
		noUsbUpdate: 'Conectado. Este firmware do headset não pode ser atualizado via USB.',
		sameFirmware: 'Conectado. O headset já tem este firmware; você pode instalá-lo novamente.',
		clickUpdate: 'Conectado. Clique em "Atualizar firmware" para instalar a {version}.',
		restarting: 'O headset está reiniciando. Se ele não voltar sozinho, clique em "Conectar headset" e selecione-o novamente.',
		listError: 'Não foi possível carregar a lista de firmwares. Verifique a conexão com a internet e recarregue a página.',
		siteAnswered: 'o site respondeu {status}',
		notDownloaded: 'Não foi possível baixar o firmware ({error}).',
		damaged: 'O firmware baixado está corrompido. Recarregue a página e tente novamente.',
		wrongFile: 'O arquivo no site contém o firmware {found}, não {wanted}.',
		notAnUpdateFile: 'Este não é um arquivo de atualização do VEKTA Lite. O nome de um arquivo de atualização termina em "-update.bin".',
		otherProduct: 'Este firmware é para outro produto ({project}).',
		notOverUsb: 'O firmware {version} não pode ser instalado via USB; somente o 2.x.',
		downloading: 'Baixando o firmware...',
		preparing: 'Preparando o headset...',
		sending: 'Enviando o firmware...',
		checking: 'Verificando o firmware...',
		restartingHeadset: 'Reiniciando o headset...',
		restartingNew: 'O headset está reiniciando com o novo firmware...',
		completed: 'Atualização de firmware concluída. O headset agora está com {firmware}.',
		backOnOld: 'O headset voltou ao firmware anterior {firmware}: o novo firmware não iniciou.',
		noReturn: 'O headset não voltou após reiniciar. Desconecte-o e conecte-o novamente.',
		notStarted: 'Atualização não iniciada. {error}',
		failedRefused: 'Falha na atualização: {error} O headset mantém o firmware anterior.',
		failedLink: 'Falha na atualização: a conexão com o headset foi perdida ({error}). Desconecte o headset, conecte-o novamente e tente outra vez.',
		refusedUpdate: 'O headset recusou a atualização: {reason}.',
		refusedChange: 'O headset recusou a alteração: {reason}.',
		code: 'código {code}',
		errorCode: 'erro {code}',
		resultUnknownOpcode: 'comando desconhecido',
		resultUnknownSetting: 'configuração desconhecida',
		resultNotSupported: 'configuração não suportada por este firmware',
		resultOutOfRange: 'valor fora do intervalo',
		resultNotSaved: 'aplicado, mas não salvo',
		updateErrorTooLarge: 'a imagem é maior que o espaço do aplicativo',
		updateErrorOtherProduct: 'a imagem pertence a outro produto',
		updateErrorVersion: 'a versão da imagem não é permitida (somente 2.x)',
		updateErrorFlash: 'erro na memória flash',
		updateErrorDamaged: 'a imagem está incompleta ou corrompida',
		reportLength: 'O relatório {id} tem {length} bytes; eram esperados {size}.',
		protocol: 'O headset usa o protocolo {major}.{minor} e esta página usa o {own}.x.',
		noAnswer: 'O headset não respondeu ao comando (comandos descartados até agora: {dropped}).',
		staysAt: 'O headset parou no byte {written} do firmware.',
		blockNotWritten: 'O headset não termina de gravar um bloco.',
		stateNotReached: 'O headset não chegou ao estado "{state}".',
	},
	fr: {
		title: 'Configuration VEKTA',
		unsupported: 'Cet outil nécessite Chrome, Edge ou Opera sur un ordinateur de bureau. Firefox, Safari et les téléphones ne peuvent pas accéder au casque.',
		headsetFirmware: 'Firmware du casque',
		notConnected: 'Non connecté',
		connect: 'Connecter le casque',
		newFirmware: 'Nouveau firmware',
		loading: 'Chargement...',
		none: 'aucun',
		file: 'Fichier : {version}',
		chooseFile: 'Choisir un fichier',
		update: 'Mettre à jour le firmware',
		updateTipTitle: 'Disponible à partir du firmware v2.0.',
		updateTip: 'Si votre casque a une version antérieure, mettez-le à jour vers la dernière version, que vous trouverez dans {link}.',
		firmwareUpdates: 'Mises à jour du firmware',
		newIn: 'Nouveautés de la {version}',
		settings: 'Paramètres',
		defaults: 'Rétablir les valeurs par défaut',
		sidetone: 'Sidetone',
		sidetoneTip: 'Entendez votre propre voix dans le casque pendant que vous parlez.',
		consoleMode: 'Mode console',
		consoleModeTip: 'Mode spécial pour les consoles. Si le son de la console est trop faible, ce mode augmente le volume du casque.',
		noiseReduction: 'Réduction du bruit',
		noiseReductionTip: 'Supprime du microphone le bruit de fond et les bruits de respiration.',
		microphoneOnly: 'Mode micro seul (pour Meta Quest)',
		microphoneOnlyTip: 'VEKTA fonctionne uniquement comme microphone, avec la sortie audio désactivée. Utile pour {link} ou chaque fois que vous n’avez besoin que du microphone. Modifier cette option redémarre le casque.',
		toMicrophoneOnly: 'Le casque redémarre, puis l’ordinateur le voit uniquement comme un microphone, sans écouteurs.',
		toHeadset: 'Le casque redémarre, puis l’ordinateur le voit de nouveau comme un casque, avec écouteurs.',
		continue: 'Continuer ?',
		idle: 'Branchez le casque en USB, puis cliquez sur « Connecter le casque ».',
		connected: 'Connecté.',
		noUsbUpdate: 'Connecté. Ce firmware du casque ne peut pas être mis à jour par USB.',
		sameFirmware: 'Connecté. Le casque a déjà ce firmware ; vous pouvez le réinstaller.',
		clickUpdate: 'Connecté. Cliquez sur « Mettre à jour le firmware » pour installer la {version}.',
		restarting: 'Le casque redémarre. S’il ne revient pas tout seul, cliquez sur « Connecter le casque » et sélectionnez-le à nouveau.',
		listError: 'La liste des firmwares n’a pas pu être chargée. Vérifiez la connexion internet et rechargez la page.',
		siteAnswered: 'le site a répondu {status}',
		notDownloaded: 'Le firmware n’a pas pu être téléchargé ({error}).',
		damaged: 'Le firmware téléchargé est endommagé. Rechargez la page et réessayez.',
		wrongFile: 'Le fichier du site contient le firmware {found}, et non {wanted}.',
		notAnUpdateFile: 'Ce n’est pas un fichier de mise à jour VEKTA Lite. Le nom d’un fichier de mise à jour se termine par « -update.bin ».',
		otherProduct: 'Ce firmware est destiné à un autre produit ({project}).',
		notOverUsb: 'Le firmware {version} ne peut pas être installé par USB ; seul le 2.x peut l’être.',
		downloading: 'Téléchargement du firmware...',
		preparing: 'Préparation du casque...',
		sending: 'Envoi du firmware...',
		checking: 'Vérification du firmware...',
		restartingHeadset: 'Redémarrage du casque...',
		restartingNew: 'Le casque redémarre avec le nouveau firmware...',
		completed: 'Mise à jour du firmware terminée. Le casque fonctionne maintenant avec {firmware}.',
		backOnOld: 'Le casque est revenu à son ancien firmware {firmware} : le nouveau firmware n’a pas démarré.',
		noReturn: 'Le casque n’est pas revenu après le redémarrage. Débranchez-le et rebranchez-le.',
		notStarted: 'Mise à jour non lancée. {error}',
		failedRefused: 'Échec de la mise à jour : {error} Le casque conserve son firmware précédent.',
		failedLink: 'Échec de la mise à jour : la connexion avec le casque a été perdue ({error}). Débranchez le casque, rebranchez-le et réessayez.',
		refusedUpdate: 'Le casque a refusé la mise à jour : {reason}.',
		refusedChange: 'Le casque a refusé la modification : {reason}.',
		code: 'code {code}',
		errorCode: 'erreur {code}',
		resultUnknownOpcode: 'commande inconnue',
		resultUnknownSetting: 'paramètre inconnu',
		resultNotSupported: 'paramètre non pris en charge par ce firmware',
		resultOutOfRange: 'valeur hors limites',
		resultNotSaved: 'appliqué, mais non enregistré',
		updateErrorTooLarge: 'l’image est plus grande que l’emplacement de l’application',
		updateErrorOtherProduct: 'l’image appartient à un autre produit',
		updateErrorVersion: 'la version de l’image n’est pas autorisée (uniquement 2.x)',
		updateErrorFlash: 'erreur de mémoire flash',
		updateErrorDamaged: 'l’image est incomplète ou endommagée',
		reportLength: 'Le rapport {id} fait {length} octets, {size} attendus.',
		protocol: 'Le casque utilise le protocole {major}.{minor}, cette page utilise le {own}.x.',
		noAnswer: 'Le casque n’a pas répondu à la commande (commandes ignorées jusqu’ici : {dropped}).',
		staysAt: 'Le casque reste bloqué à l’octet {written} du firmware.',
		blockNotWritten: 'Le casque ne termine pas l’écriture d’un bloc.',
		stateNotReached: 'Le casque n’a pas atteint l’état « {state} ».',
	},
	fi: {
		title: 'VEKTA-asetukset',
		unsupported: 'Tämä työkalu vaatii Chromen, Edgen tai Operan pöytätietokoneella. Firefox, Safari ja puhelimet eivät saa yhteyttä kuulokkeisiin.',
		headsetFirmware: 'Kuulokkeiden laiteohjelmisto',
		notConnected: 'Ei yhdistetty',
		connect: 'Yhdistä kuulokkeet',
		newFirmware: 'Uusi laiteohjelmisto',
		loading: 'Ladataan...',
		none: 'ei mitään',
		file: 'Tiedosto: {version}',
		chooseFile: 'Valitse tiedosto',
		update: 'Päivitä laiteohjelmisto',
		updateTipTitle: 'Käytettävissä laiteohjelmistosta v2.0 alkaen.',
		updateTip: 'Jos kuulokkeissasi on vanhempi versio, päivitä ne uusimpaan versioon, jonka löydät kohdasta {link}.',
		firmwareUpdates: 'Laiteohjelmistopäivitykset',
		newIn: 'Uutta versiossa {version}',
		settings: 'Asetukset',
		defaults: 'Palauta oletukset',
		sidetone: 'Sidetone',
		sidetoneTip: 'Kuule oma äänesi kuulokkeista puhuessasi.',
		consoleMode: 'Konsolitila',
		consoleModeTip: 'Erityistila pelikonsoleille. Jos konsolin ääni kuuluu liian hiljaa, tämä tila nostaa kuulokkeiden äänenvoimakkuutta.',
		noiseReduction: 'Kohinanvaimennus',
		noiseReductionTip: 'Poistaa mikrofonista taustamelun ja hengitysäänet.',
		microphoneOnly: 'Pelkkä mikrofoni -tila (Meta Questille)',
		microphoneOnlyTip: 'VEKTA toimii pelkkänä mikrofonina, ja äänilähtö on pois päältä. Hyödyllinen {link} -laitteen kanssa tai aina, kun tarvitset vain mikrofonia. Tämän asetuksen muuttaminen käynnistää kuulokkeet uudelleen.',
		toMicrophoneOnly: 'Kuulokkeet käynnistyvät uudelleen, ja tietokone näkee ne sen jälkeen pelkkänä mikrofonina ilman äänentoistoa.',
		toHeadset: 'Kuulokkeet käynnistyvät uudelleen, ja tietokone näkee ne sen jälkeen taas kuulokkeina äänentoiston kanssa.',
		continue: 'Jatketaanko?',
		idle: 'Liitä kuulokkeet USB:llä ja napsauta sitten Yhdistä kuulokkeet.',
		connected: 'Yhdistetty.',
		noUsbUpdate: 'Yhdistetty. Tätä kuulokkeiden laiteohjelmistoa ei voi päivittää USB:n kautta.',
		sameFirmware: 'Yhdistetty. Kuulokkeissa on jo tämä laiteohjelmisto; voit asentaa sen uudelleen.',
		clickUpdate: 'Yhdistetty. Asenna {version} napsauttamalla Päivitä laiteohjelmisto.',
		restarting: 'Kuulokkeet käynnistyvät uudelleen. Jos ne eivät palaa itsestään, napsauta Yhdistä kuulokkeet ja valitse ne uudelleen.',
		listError: 'Laiteohjelmistoluetteloa ei voitu ladata. Tarkista internetyhteys ja lataa sivu uudelleen.',
		siteAnswered: 'sivusto vastasi {status}',
		notDownloaded: 'Laiteohjelmistoa ei voitu ladata ({error}).',
		damaged: 'Ladattu laiteohjelmisto on vioittunut. Lataa sivu uudelleen ja yritä uudelleen.',
		wrongFile: 'Sivuston tiedostossa on laiteohjelmisto {found}, ei {wanted}.',
		notAnUpdateFile: 'Tämä ei ole VEKTA Lite -päivitystiedosto. Päivitystiedoston nimi päättyy "-update.bin".',
		otherProduct: 'Tämä laiteohjelmisto on toiselle tuotteelle ({project}).',
		notOverUsb: 'Laiteohjelmistoa {version} ei voi asentaa USB:n kautta; vain 2.x-versiot voi.',
		downloading: 'Ladataan laiteohjelmistoa...',
		preparing: 'Valmistellaan kuulokkeita...',
		sending: 'Lähetetään laiteohjelmistoa...',
		checking: 'Tarkistetaan laiteohjelmistoa...',
		restartingHeadset: 'Käynnistetään kuulokkeet uudelleen...',
		restartingNew: 'Kuulokkeet käynnistyvät uudelleen uudella laiteohjelmistolla...',
		completed: 'Laiteohjelmiston päivitys valmis. Kuulokkeissa on nyt {firmware}.',
		backOnOld: 'Kuulokkeet palasivat vanhaan laiteohjelmistoon {firmware}: uusi laiteohjelmisto ei käynnistynyt.',
		noReturn: 'Kuulokkeet eivät palanneet uudelleenkäynnistyksen jälkeen. Irrota ne ja liitä ne uudelleen.',
		notStarted: 'Päivitystä ei aloitettu. {error}',
		failedRefused: 'Päivitys epäonnistui: {error} Kuulokkeisiin jää aiempi laiteohjelmisto.',
		failedLink: 'Päivitys epäonnistui: yhteys kuulokkeisiin katkesi ({error}). Irrota kuulokkeet, liitä ne uudelleen ja yritä uudelleen.',
		refusedUpdate: 'Kuulokkeet hylkäsivät päivityksen: {reason}.',
		refusedChange: 'Kuulokkeet hylkäsivät muutoksen: {reason}.',
		code: 'koodi {code}',
		errorCode: 'virhe {code}',
		resultUnknownOpcode: 'tuntematon komento',
		resultUnknownSetting: 'tuntematon asetus',
		resultNotSupported: 'tämä laiteohjelmisto ei tue asetusta',
		resultOutOfRange: 'arvo sallitun alueen ulkopuolella',
		resultNotSaved: 'otettu käyttöön, mutta ei tallennettu',
		updateErrorTooLarge: 'ohjelmistokuva on suurempi kuin sovellukselle varattu tila',
		updateErrorOtherProduct: 'ohjelmistokuva kuuluu toiselle tuotteelle',
		updateErrorVersion: 'ohjelmistokuvan versio ei ole sallittu (vain 2.x)',
		updateErrorFlash: 'flash-muistin virhe',
		updateErrorDamaged: 'ohjelmistokuva on puutteellinen tai vioittunut',
		reportLength: 'Raportin {id} pituus on {length} tavua, odotettiin {size}.',
		protocol: 'Kuulokkeet käyttävät protokollaa {major}.{minor}, tämä sivu käyttää protokollaa {own}.x.',
		noAnswer: 'Kuulokkeet eivät vastanneet komentoon (tähän mennessä hylätyt komennot: {dropped}).',
		staysAt: 'Kuulokkeet pysyvät laiteohjelmiston tavussa {written}.',
		blockNotWritten: 'Kuulokkeet eivät saa lohkon kirjoitusta valmiiksi.',
		stateNotReached: 'Kuulokkeet eivät saavuttaneet tilaa "{state}".',
	},
	sv: {
		title: 'VEKTA-konfiguration',
		unsupported: 'Det här verktyget kräver Chrome, Edge eller Opera på en stationär dator. Firefox, Safari och mobiler kan inte nå headsetet.',
		headsetFirmware: 'Headsetets firmware',
		notConnected: 'Inte anslutet',
		connect: 'Anslut headset',
		newFirmware: 'Ny firmware',
		loading: 'Läser in...',
		none: 'ingen',
		file: 'Fil: {version}',
		chooseFile: 'Välj fil',
		update: 'Uppdatera firmware',
		updateTipTitle: 'Tillgängligt från firmware v2.0.',
		updateTip: 'Om ditt headset har en äldre version, uppdatera det till den senaste versionen, som du hittar under {link}.',
		firmwareUpdates: 'Firmwareuppdateringar',
		newIn: 'Nytt i {version}',
		settings: 'Inställningar',
		defaults: 'Återställ standardvärden',
		sidetone: 'Sidetone',
		sidetoneTip: 'Hör din egen röst i hörlurarna medan du pratar.',
		consoleMode: 'Konsolläge',
		consoleModeTip: 'Specialläge för spelkonsoler. Om konsolens ljud är för lågt höjer det här läget volymen i hörlurarna.',
		noiseReduction: 'Brusreducering',
		noiseReductionTip: 'Tar bort bakgrundsbrus och andningsljud från mikrofonen.',
		microphoneOnly: 'Läge: endast mikrofon (för Meta Quest)',
		microphoneOnlyTip: 'Gör att VEKTA bara fungerar som mikrofon, med ljudutgången avstängd. Praktiskt för {link} eller när du bara behöver mikrofonen. Om du ändrar det här alternativet startas headsetet om.',
		toMicrophoneOnly: 'Headsetet startas om och visas sedan för datorn endast som en mikrofon, utan hörlurar.',
		toHeadset: 'Headsetet startas om och visas sedan för datorn som ett headset igen, med hörlurar.',
		continue: 'Fortsätta?',
		idle: 'Anslut headsetet via USB och klicka sedan på Anslut headset.',
		connected: 'Anslutet.',
		noUsbUpdate: 'Anslutet. Den här headset-firmwaren kan inte uppdateras via USB.',
		sameFirmware: 'Anslutet. Headsetet har redan den här firmwaren; du kan installera den igen.',
		clickUpdate: 'Anslutet. Klicka på Uppdatera firmware för att installera {version}.',
		restarting: 'Headsetet startar om. Om det inte kommer tillbaka av sig självt, klicka på Anslut headset och välj det igen.',
		listError: 'Firmwarelistan kunde inte läsas in. Kontrollera internetanslutningen och ladda om sidan.',
		siteAnswered: 'webbplatsen svarade {status}',
		notDownloaded: 'Firmwaren kunde inte laddas ned ({error}).',
		damaged: 'Den nedladdade firmwaren är skadad. Ladda om sidan och försök igen.',
		wrongFile: 'Filen på webbplatsen innehåller firmware {found}, inte {wanted}.',
		notAnUpdateFile: 'Det här är ingen uppdateringsfil för VEKTA Lite. Namnet på en uppdateringsfil slutar med "-update.bin".',
		otherProduct: 'Den här firmwaren är för en annan produkt ({project}).',
		notOverUsb: 'Firmware {version} kan inte installeras via USB; det kan bara 2.x.',
		downloading: 'Laddar ned firmware...',
		preparing: 'Förbereder headsetet...',
		sending: 'Skickar firmware...',
		checking: 'Kontrollerar firmware...',
		restartingHeadset: 'Startar om headsetet...',
		restartingNew: 'Headsetet startar om med den nya firmwaren...',
		completed: 'Firmwareuppdateringen är klar. Headsetet kör nu {firmware}.',
		backOnOld: 'Headsetet är tillbaka på sin gamla firmware {firmware}: den nya firmwaren startade inte.',
		noReturn: 'Headsetet kom inte tillbaka efter omstarten. Koppla ur det och anslut det igen.',
		notStarted: 'Uppdateringen startades inte. {error}',
		failedRefused: 'Uppdateringen misslyckades: {error} Headsetet behåller sin tidigare firmware.',
		failedLink: 'Uppdateringen misslyckades: anslutningen till headsetet bröts ({error}). Koppla ur headsetet, anslut det igen och försök på nytt.',
		refusedUpdate: 'Headsetet nekade uppdateringen: {reason}.',
		refusedChange: 'Headsetet nekade ändringen: {reason}.',
		code: 'kod {code}',
		errorCode: 'fel {code}',
		resultUnknownOpcode: 'okänt kommando',
		resultUnknownSetting: 'okänd inställning',
		resultNotSupported: 'inställningen stöds inte av den här firmwaren',
		resultOutOfRange: 'värdet är utanför intervallet',
		resultNotSaved: 'tillämpad, men inte sparad',
		updateErrorTooLarge: 'avbildningen är större än appens minnesplats',
		updateErrorOtherProduct: 'avbildningen hör till en annan produkt',
		updateErrorVersion: 'avbildningens version är inte tillåten (endast 2.x)',
		updateErrorFlash: 'flashminnesfel',
		updateErrorDamaged: 'avbildningen är ofullständig eller skadad',
		reportLength: 'Rapport {id} är {length} byte lång, förväntat {size}.',
		protocol: 'Headsetet använder protokoll {major}.{minor}, den här sidan använder {own}.x.',
		noAnswer: 'Headsetet svarade inte på kommandot (kommandon som hittills tappats: {dropped}).',
		staysAt: 'Headsetet stannar vid byte {written} av firmwaren.',
		blockNotWritten: 'Headsetet blir inte klart med att skriva ett block.',
		stateNotReached: 'Headsetet nådde inte tillståndet "{state}".',
	},
	it: {
		title: 'Configurazione VEKTA',
		unsupported: 'Questo strumento richiede Chrome, Edge o Opera su un computer desktop. Firefox, Safari e gli smartphone non possono accedere alle cuffie.',
		headsetFirmware: 'Firmware delle cuffie',
		notConnected: 'Non collegate',
		connect: 'Collega le cuffie',
		newFirmware: 'Nuovo firmware',
		loading: 'Caricamento...',
		none: 'nessuno',
		file: 'File: {version}',
		chooseFile: 'Scegli file',
		update: 'Aggiorna firmware',
		updateTipTitle: 'Disponibile dal firmware v2.0.',
		updateTip: 'Se le tue cuffie hanno una versione precedente, aggiornale alla versione più recente, che trovi in {link}.',
		firmwareUpdates: 'Aggiornamenti firmware',
		newIn: 'Novità della {version}',
		settings: 'Impostazioni',
		defaults: 'Ripristina predefiniti',
		sidetone: 'Sidetone',
		sidetoneTip: 'Senti la tua voce nelle cuffie mentre parli.',
		consoleMode: 'Modalità console',
		consoleModeTip: 'Modalità speciale per le console. Se l’audio della console è troppo basso, questa modalità alza il volume delle cuffie.',
		noiseReduction: 'Riduzione del rumore',
		noiseReductionTip: 'Elimina dal microfono il rumore di fondo e il suono del respiro.',
		microphoneOnly: 'Modalità solo microfono (per Meta Quest)',
		microphoneOnlyTip: 'Fa funzionare VEKTA solo come microfono, con l’uscita audio disattivata. Utile per {link} o ogni volta che ti serve solo il microfono. Modificare questa opzione riavvia le cuffie.',
		toMicrophoneOnly: 'Le cuffie si riavviano e poi il computer le vede solo come microfono, senza uscita audio.',
		toHeadset: 'Le cuffie si riavviano e poi il computer le vede di nuovo come cuffie, con uscita audio.',
		continue: 'Continuare?',
		idle: 'Collega le cuffie tramite USB, poi fai clic su «Collega le cuffie».',
		connected: 'Collegate.',
		noUsbUpdate: 'Collegate. Questo firmware delle cuffie non si può aggiornare tramite USB.',
		sameFirmware: 'Collegate. Le cuffie hanno già questo firmware; puoi installarlo di nuovo.',
		clickUpdate: 'Collegate. Fai clic su «Aggiorna firmware» per installare la {version}.',
		restarting: 'Le cuffie si stanno riavviando. Se non si ricollegano da sole, fai clic su «Collega le cuffie» e selezionale di nuovo.',
		listError: 'Impossibile caricare l’elenco dei firmware. Controlla la connessione a internet e ricarica la pagina.',
		siteAnswered: 'il sito ha risposto {status}',
		notDownloaded: 'Impossibile scaricare il firmware ({error}).',
		damaged: 'Il firmware scaricato è danneggiato. Ricarica la pagina e riprova.',
		wrongFile: 'Il file sul sito contiene il firmware {found}, non {wanted}.',
		notAnUpdateFile: 'Questo non è un file di aggiornamento VEKTA Lite. Il nome di un file di aggiornamento termina con «-update.bin».',
		otherProduct: 'Questo firmware è per un altro prodotto ({project}).',
		notOverUsb: 'Il firmware {version} non si può installare tramite USB; solo il 2.x.',
		downloading: 'Download del firmware...',
		preparing: 'Preparazione delle cuffie...',
		sending: 'Invio del firmware...',
		checking: 'Verifica del firmware...',
		restartingHeadset: 'Riavvio delle cuffie...',
		restartingNew: 'Le cuffie si stanno riavviando con il nuovo firmware...',
		completed: 'Aggiornamento del firmware completato. Le cuffie ora usano {firmware}.',
		backOnOld: 'Le cuffie sono tornate al firmware precedente {firmware}: il nuovo firmware non si è avviato.',
		noReturn: 'Le cuffie non si sono ricollegate dopo il riavvio. Scollegale e ricollegale.',
		notStarted: 'Aggiornamento non avviato. {error}',
		failedRefused: 'Aggiornamento non riuscito: {error} Le cuffie mantengono il firmware precedente.',
		failedLink: 'Aggiornamento non riuscito: la connessione con le cuffie si è interrotta ({error}). Scollega le cuffie, ricollegale e riprova.',
		refusedUpdate: 'Le cuffie hanno rifiutato l’aggiornamento: {reason}.',
		refusedChange: 'Le cuffie hanno rifiutato la modifica: {reason}.',
		code: 'codice {code}',
		errorCode: 'errore {code}',
		resultUnknownOpcode: 'comando sconosciuto',
		resultUnknownSetting: 'impostazione sconosciuta',
		resultNotSupported: 'impostazione non supportata da questo firmware',
		resultOutOfRange: 'valore fuori intervallo',
		resultNotSaved: 'applicata, ma non salvata',
		updateErrorTooLarge: 'l’immagine è più grande dello spazio dell’app',
		updateErrorOtherProduct: 'l’immagine appartiene a un altro prodotto',
		updateErrorVersion: 'la versione dell’immagine non è consentita (solo 2.x)',
		updateErrorFlash: 'errore della memoria flash',
		updateErrorDamaged: 'l’immagine è incompleta o danneggiata',
		reportLength: 'Il report {id} è lungo {length} byte, ne erano attesi {size}.',
		protocol: 'Le cuffie usano il protocollo {major}.{minor}, questa pagina usa il {own}.x.',
		noAnswer: 'Le cuffie non hanno risposto al comando (comandi scartati finora: {dropped}).',
		staysAt: 'Le cuffie restano ferme al byte {written} del firmware.',
		blockNotWritten: 'Le cuffie non finiscono di scrivere un blocco.',
		stateNotReached: 'Le cuffie non hanno raggiunto lo stato «{state}».',
	},
	nl: {
		title: 'VEKTA-configuratie',
		unsupported: 'Deze tool heeft Chrome, Edge of Opera op een desktopcomputer nodig. Firefox, Safari en telefoons kunnen de headset niet bereiken.',
		headsetFirmware: 'Firmware van de headset',
		notConnected: 'Niet verbonden',
		connect: 'Headset verbinden',
		newFirmware: 'Nieuwe firmware',
		loading: 'Laden...',
		none: 'geen',
		file: 'Bestand: {version}',
		chooseFile: 'Bestand kiezen',
		update: 'Firmware bijwerken',
		updateTipTitle: 'Beschikbaar vanaf firmware v2.0.',
		updateTip: 'Heeft je headset een oudere versie? Werk hem dan bij naar de nieuwste versie, die je vindt onder {link}.',
		firmwareUpdates: 'Firmware-updates',
		newIn: 'Nieuw in {version}',
		settings: 'Instellingen',
		defaults: 'Standaardwaarden herstellen',
		sidetone: 'Sidetone',
		sidetoneTip: 'Hoor je eigen stem in de koptelefoon terwijl je praat.',
		consoleMode: 'Consolemodus',
		consoleModeTip: 'Speciale modus voor consoles. Als het geluid van de console te zacht is, verhoogt deze modus het volume van de koptelefoon.',
		noiseReduction: 'Ruisonderdrukking',
		noiseReductionTip: 'Verwijdert achtergrondgeluid en ademgeluiden uit de microfoon.',
		microphoneOnly: 'Alleen-microfoonmodus (voor Meta Quest)',
		microphoneOnlyTip: 'Laat VEKTA alleen als microfoon werken, met de audio-uitgang uitgeschakeld. Handig voor {link} of wanneer je alleen de microfoon nodig hebt. Als je deze optie wijzigt, start de headset opnieuw op.',
		toMicrophoneOnly: 'De headset start opnieuw op en verschijnt daarna op de computer alleen als microfoon, zonder koptelefoon.',
		toHeadset: 'De headset start opnieuw op en verschijnt daarna op de computer weer als headset, met koptelefoon.',
		continue: 'Doorgaan?',
		idle: 'Sluit de headset aan via USB en klik daarna op Headset verbinden.',
		connected: 'Verbonden.',
		noUsbUpdate: 'Verbonden. Deze headsetfirmware kan niet via USB worden bijgewerkt.',
		sameFirmware: 'Verbonden. De headset heeft deze firmware al; je kunt hem opnieuw installeren.',
		clickUpdate: 'Verbonden. Klik op Firmware bijwerken om {version} te installeren.',
		restarting: 'De headset start opnieuw op. Komt hij niet vanzelf terug, klik dan op Headset verbinden en kies hem opnieuw.',
		listError: 'De firmwarelijst kon niet worden geladen. Controleer de internetverbinding en laad de pagina opnieuw.',
		siteAnswered: 'de site antwoordde {status}',
		notDownloaded: 'De firmware kon niet worden gedownload ({error}).',
		damaged: 'De gedownloade firmware is beschadigd. Laad de pagina opnieuw en probeer het nog eens.',
		wrongFile: 'Het bestand op de site bevat firmware {found}, niet {wanted}.',
		notAnUpdateFile: 'Dit is geen VEKTA Lite-updatebestand. De naam van een updatebestand eindigt op "-update.bin".',
		otherProduct: 'Deze firmware is voor een ander product ({project}).',
		notOverUsb: 'Firmware {version} kan niet via USB worden geïnstalleerd; alleen 2.x kan dat.',
		downloading: 'Firmware downloaden...',
		preparing: 'Headset voorbereiden...',
		sending: 'Firmware verzenden...',
		checking: 'Firmware controleren...',
		restartingHeadset: 'Headset opnieuw opstarten...',
		restartingNew: 'De headset start opnieuw op met de nieuwe firmware...',
		completed: 'Firmware-update voltooid. De headset draait nu {firmware}.',
		backOnOld: 'De headset is terug op zijn oude firmware {firmware}: de nieuwe firmware is niet gestart.',
		noReturn: 'De headset is na het opnieuw opstarten niet teruggekomen. Koppel hem los en sluit hem opnieuw aan.',
		notStarted: 'Update niet gestart. {error}',
		failedRefused: 'Update mislukt: {error} De headset houdt zijn vorige firmware.',
		failedLink: 'Update mislukt: de verbinding met de headset is verbroken ({error}). Koppel de headset los, sluit hem opnieuw aan en probeer het nog eens.',
		refusedUpdate: 'De headset heeft de update geweigerd: {reason}.',
		refusedChange: 'De headset heeft de wijziging geweigerd: {reason}.',
		code: 'code {code}',
		errorCode: 'fout {code}',
		resultUnknownOpcode: 'onbekende opdracht',
		resultUnknownSetting: 'onbekende instelling',
		resultNotSupported: 'instelling wordt niet ondersteund door deze firmware',
		resultOutOfRange: 'waarde buiten bereik',
		resultNotSaved: 'toegepast, maar niet opgeslagen',
		updateErrorTooLarge: 'de image is groter dan de app-ruimte',
		updateErrorOtherProduct: 'de image hoort bij een ander product',
		updateErrorVersion: 'de versie van de image is niet toegestaan (alleen 2.x)',
		updateErrorFlash: 'flashfout',
		updateErrorDamaged: 'de image is onvolledig of beschadigd',
		reportLength: 'Rapport {id} is {length} bytes lang, verwacht {size}.',
		protocol: 'De headset gebruikt protocol {major}.{minor}, deze pagina gebruikt {own}.x.',
		noAnswer: 'De headset heeft niet op de opdracht gereageerd (tot nu toe genegeerde opdrachten: {dropped}).',
		staysAt: 'De headset blijft hangen bij byte {written} van de firmware.',
		blockNotWritten: 'De headset rondt het schrijven van een blok niet af.',
		stateNotReached: 'De headset heeft de status "{state}" niet bereikt.',
	},
	ar: {
		title: 'إعدادات VEKTA',
		unsupported: 'تتطلب هذه الأداة متصفح Chrome أو Edge أو Opera على حاسوب مكتبي. لا يمكن لـ Firefox وSafari والهواتف الوصول إلى سماعة الرأس.',
		headsetFirmware: 'البرنامج الثابت لسماعة الرأس',
		notConnected: 'غير متصلة',
		connect: 'توصيل سماعة الرأس',
		newFirmware: 'البرنامج الثابت الجديد',
		loading: 'جارٍ التحميل...',
		none: 'لا يوجد',
		file: 'ملف: {version}',
		chooseFile: 'اختيار ملف',
		update: 'تحديث البرنامج الثابت',
		updateTipTitle: 'متاح بدءًا من البرنامج الثابت v2.0.',
		updateTip: 'إذا كان إصدار سماعتك أقدم، فحدّثها إلى أحدث إصدار، وستجده في {link}.',
		firmwareUpdates: 'تحديثات البرنامج الثابت',
		newIn: 'الجديد في {version}',
		settings: 'الإعدادات',
		defaults: 'استعادة الإعدادات الافتراضية',
		sidetone: 'النغمة الجانبية',
		sidetoneTip: 'اسمع صوتك في سماعات الأذن أثناء التحدث.',
		consoleMode: 'وضع أجهزة الألعاب',
		consoleModeTip: 'وضع خاص بأجهزة الألعاب. إذا كان صوت جهاز الألعاب منخفضًا جدًا، يرفع هذا الوضع مستوى صوت سماعات الأذن.',
		noiseReduction: 'تقليل الضوضاء',
		noiseReductionTip: 'يزيل ضوضاء الخلفية وأصوات التنفس من الميكروفون.',
		microphoneOnly: 'وضع الميكروفون فقط (لـ Meta Quest)',
		microphoneOnlyTip: 'يجعل VEKTA يعمل كميكروفون فقط، مع إيقاف إخراج الصوت. مفيد لـ {link} أو كلما احتجت إلى الميكروفون فقط. يؤدي تغيير هذا الخيار إلى إعادة تشغيل سماعة الرأس.',
		toMicrophoneOnly: 'ستُعاد تشغيل سماعة الرأس، ثم سيتعرّف عليها الحاسوب كميكروفون فقط، دون سماعات أذن.',
		toHeadset: 'ستُعاد تشغيل سماعة الرأس، ثم سيتعرّف عليها الحاسوب مجددًا كسماعة رأس، مع سماعات الأذن.',
		continue: 'هل تريد المتابعة؟',
		idle: 'وصّل سماعة الرأس عبر USB، ثم انقر على «توصيل سماعة الرأس».',
		connected: 'متصلة.',
		noUsbUpdate: 'متصلة. لا يمكن تحديث هذا البرنامج الثابت للسماعة عبر USB.',
		sameFirmware: 'متصلة. السماعة تحتوي بالفعل على هذا البرنامج الثابت؛ يمكنك تثبيته مرة أخرى.',
		clickUpdate: 'متصلة. انقر على «تحديث البرنامج الثابت» لتثبيت {version}.',
		restarting: 'تتم إعادة تشغيل سماعة الرأس. إذا لم تعد تلقائيًا، فانقر على «توصيل سماعة الرأس» واخترها مرة أخرى.',
		listError: 'تعذّر تحميل قائمة البرامج الثابتة. تحقّق من الاتصال بالإنترنت وأعد تحميل الصفحة.',
		siteAnswered: 'ردّ الموقع بـ {status}',
		notDownloaded: 'تعذّر تنزيل البرنامج الثابت ({error}).',
		damaged: 'البرنامج الثابت الذي تم تنزيله تالف. أعد تحميل الصفحة وحاول مرة أخرى.',
		wrongFile: 'يحتوي الملف الموجود على الموقع على البرنامج الثابت {found}، وليس {wanted}.',
		notAnUpdateFile: 'هذا ليس ملف تحديث لـ VEKTA Lite. ينتهي اسم ملف التحديث بـ "-update.bin".',
		otherProduct: 'هذا البرنامج الثابت مخصص لمنتج آخر ({project}).',
		notOverUsb: 'لا يمكن تثبيت البرنامج الثابت {version} عبر USB؛ يمكن تثبيت الإصدار 2.x فقط.',
		downloading: 'جارٍ تنزيل البرنامج الثابت...',
		preparing: 'جارٍ تجهيز سماعة الرأس...',
		sending: 'جارٍ إرسال البرنامج الثابت...',
		checking: 'جارٍ التحقق من البرنامج الثابت...',
		restartingHeadset: 'جارٍ إعادة تشغيل سماعة الرأس...',
		restartingNew: 'تتم إعادة تشغيل سماعة الرأس بالبرنامج الثابت الجديد...',
		completed: 'اكتمل تحديث البرنامج الثابت. تعمل سماعة الرأس الآن بالإصدار {firmware}.',
		backOnOld: 'عادت سماعة الرأس إلى برنامجها الثابت القديم {firmware}: لم يبدأ البرنامج الثابت الجديد.',
		noReturn: 'لم تعد سماعة الرأس بعد إعادة التشغيل. افصلها ثم وصّلها مرة أخرى.',
		notStarted: 'لم يبدأ التحديث. {error}',
		failedRefused: 'فشل التحديث: {error} تحتفظ سماعة الرأس ببرنامجها الثابت السابق.',
		failedLink: 'فشل التحديث: انقطع الاتصال بسماعة الرأس ({error}). افصل السماعة ثم وصّلها مرة أخرى وأعد المحاولة.',
		refusedUpdate: 'رفضت سماعة الرأس التحديث: {reason}.',
		refusedChange: 'رفضت سماعة الرأس التغيير: {reason}.',
		code: 'الرمز {code}',
		errorCode: 'الخطأ {code}',
		resultUnknownOpcode: 'أمر غير معروف',
		resultUnknownSetting: 'إعداد غير معروف',
		resultNotSupported: 'إعداد لا يدعمه هذا البرنامج الثابت',
		resultOutOfRange: 'قيمة خارج النطاق',
		resultNotSaved: 'تم التطبيق، لكن لم يتم الحفظ',
		updateErrorTooLarge: 'الصورة أكبر من مساحة التطبيق',
		updateErrorOtherProduct: 'الصورة تخص منتجًا آخر',
		updateErrorVersion: 'إصدار الصورة غير مسموح به (2.x فقط)',
		updateErrorFlash: 'خطأ في ذاكرة الفلاش',
		updateErrorDamaged: 'الصورة غير مكتملة أو تالفة',
		reportLength: 'طول التقرير {id} هو {length} بايت، والمتوقع {size}.',
		protocol: 'تستخدم سماعة الرأس البروتوكول {major}.{minor}، وتستخدم هذه الصفحة {own}.x.',
		noAnswer: 'لم تستجب سماعة الرأس للأمر (الأوامر التي تم تجاهلها حتى الآن: {dropped}).',
		staysAt: 'تتوقف سماعة الرأس عند البايت {written} من البرنامج الثابت.',
		blockNotWritten: 'لا تُكمل سماعة الرأس كتابة الكتلة.',
		stateNotReached: 'لم تصل سماعة الرأس إلى الحالة "{state}".',
	},
	ru: {
		title: 'Настройка VEKTA',
		unsupported: 'Для этого инструмента нужен Chrome, Edge или Opera на настольном компьютере. Firefox, Safari и телефоны не могут подключиться к гарнитуре.',
		headsetFirmware: 'Прошивка гарнитуры',
		notConnected: 'Не подключена',
		connect: 'Подключить гарнитуру',
		newFirmware: 'Новая прошивка',
		loading: 'Загрузка...',
		none: 'нет',
		file: 'Файл: {version}',
		chooseFile: 'Выбрать файл',
		update: 'Обновить прошивку',
		updateTipTitle: 'Доступно начиная с прошивки v2.0.',
		updateTip: 'Если на вашей гарнитуре более ранняя версия, обновите её до последней версии, которую можно найти в разделе {link}.',
		firmwareUpdates: 'Обновления прошивки',
		newIn: 'Что нового в {version}',
		settings: 'Настройки',
		defaults: 'Восстановить настройки по умолчанию',
		sidetone: 'Самопрослушивание',
		sidetoneTip: 'Позволяет слышать свой голос в наушниках во время разговора.',
		consoleMode: 'Режим консоли',
		consoleModeTip: 'Специальный режим для игровых консолей. Если звук консоли слишком тихий, этот режим увеличивает громкость наушников.',
		noiseReduction: 'Шумоподавление',
		noiseReductionTip: 'Убирает из микрофона фоновый шум и звуки дыхания.',
		microphoneOnly: 'Режим «только микрофон» (для Meta Quest)',
		microphoneOnlyTip: 'VEKTA работает только как микрофон, вывод звука отключён. Полезно для {link} или в любой ситуации, когда нужен только микрофон. При изменении этой настройки гарнитура перезапускается.',
		toMicrophoneOnly: 'Гарнитура перезапустится, и затем компьютер будет видеть её только как микрофон, без наушников.',
		toHeadset: 'Гарнитура перезапустится, и затем компьютер снова будет видеть её как гарнитуру, с наушниками.',
		continue: 'Продолжить?',
		idle: 'Подключите гарнитуру по USB, затем нажмите «Подключить гарнитуру».',
		connected: 'Подключена.',
		noUsbUpdate: 'Подключена. Эту прошивку гарнитуры нельзя обновить по USB.',
		sameFirmware: 'Подключена. На гарнитуре уже установлена эта прошивка; её можно установить повторно.',
		clickUpdate: 'Подключена. Нажмите «Обновить прошивку», чтобы установить {version}.',
		restarting: 'Гарнитура перезапускается. Если она не подключится сама, нажмите «Подключить гарнитуру» и выберите её снова.',
		listError: 'Не удалось загрузить список прошивок. Проверьте подключение к интернету и перезагрузите страницу.',
		siteAnswered: 'сайт ответил {status}',
		notDownloaded: 'Не удалось скачать прошивку ({error}).',
		damaged: 'Скачанная прошивка повреждена. Перезагрузите страницу и попробуйте снова.',
		wrongFile: 'Файл на сайте содержит прошивку {found}, а не {wanted}.',
		notAnUpdateFile: 'Это не файл обновления VEKTA Lite. Имя файла обновления заканчивается на «-update.bin».',
		otherProduct: 'Эта прошивка предназначена для другого устройства ({project}).',
		notOverUsb: 'Прошивку {version} нельзя установить по USB; это возможно только для 2.x.',
		downloading: 'Скачивание прошивки...',
		preparing: 'Подготовка гарнитуры...',
		sending: 'Отправка прошивки...',
		checking: 'Проверка прошивки...',
		restartingHeadset: 'Перезапуск гарнитуры...',
		restartingNew: 'Гарнитура перезапускается с новой прошивкой...',
		completed: 'Обновление прошивки завершено. Теперь на гарнитуре {firmware}.',
		backOnOld: 'Гарнитура вернулась к старой прошивке {firmware}: новая прошивка не запустилась.',
		noReturn: 'Гарнитура не подключилась после перезапуска. Отключите её и подключите снова.',
		notStarted: 'Обновление не начато. {error}',
		failedRefused: 'Ошибка обновления: {error} На гарнитуре осталась прежняя прошивка.',
		failedLink: 'Ошибка обновления: связь с гарнитурой потеряна ({error}). Отключите гарнитуру, подключите её снова и повторите попытку.',
		refusedUpdate: 'Гарнитура отклонила обновление: {reason}.',
		refusedChange: 'Гарнитура отклонила изменение: {reason}.',
		code: 'код {code}',
		errorCode: 'ошибка {code}',
		resultUnknownOpcode: 'неизвестная команда',
		resultUnknownSetting: 'неизвестная настройка',
		resultNotSupported: 'настройка не поддерживается этой прошивкой',
		resultOutOfRange: 'значение вне допустимого диапазона',
		resultNotSaved: 'применено, но не сохранено',
		updateErrorTooLarge: 'образ больше раздела приложения',
		updateErrorOtherProduct: 'образ предназначен для другого устройства',
		updateErrorVersion: 'версия образа не разрешена (только 2.x)',
		updateErrorFlash: 'ошибка флеш-памяти',
		updateErrorDamaged: 'образ неполный или повреждён',
		reportLength: 'Длина отчёта {id} — {length} байт, ожидалось {size}.',
		protocol: 'Гарнитура использует протокол {major}.{minor}, эта страница — {own}.x.',
		noAnswer: 'Гарнитура не ответила на команду (отброшено команд на данный момент: {dropped}).',
		staysAt: 'Гарнитура остановилась на байте {written} прошивки.',
		blockNotWritten: 'Гарнитура не завершает запись блока.',
		stateNotReached: 'Гарнитура не перешла в состояние «{state}».',
	},
};

customElements.define('vekta-tool', VektaTool);