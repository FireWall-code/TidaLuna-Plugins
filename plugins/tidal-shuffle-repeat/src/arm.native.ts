// Runs in the Electron MAIN process (backend) — owns the TIDAL window, required
// for SMTC GetForWindow. Loads the napi-rs addon once and exposes thin async
// wrappers the renderer can call over Luna's IPC bridge.

import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NATIVE_IA32_BASE64 } from "./native-bin";

interface SmtcNative {
	hello(): string;
	findOwnWindow(): { hwnd: number; title: string };
	armShuffleRepeat(hwnd: number): string;
	pollRequests(): {
		shuffle: boolean | null;
		repeat: number | null;
		button: string | null;
		position: number | null;
	};
	setShuffleState(enabled: boolean): void;
	setRepeatState(tidalMode: number): void;
	updateMetadata(
		title: string,
		artist: string,
		album: string,
		coverUrl: string,
		albumArtist: string,
		trackNumber: number,
		albumTrackCount: number,
		genre: string,
	): void;
	setPlaying(playing: boolean): void;
	updateTimeline(positionSecs: number, durationSecs: number): void;
}

let native: SmtcNative | null = null;
function load(): SmtcNative {
	if (native) return native;
	// TIDAL desktop is 32-bit Electron (ia32). Decode the embedded addon, write
	// it to a temp file, and require it from there — fully self-contained, no
	// absolute paths, so the plugin is shareable.
	if (process.arch !== "ia32") {
		throw new Error(`unsupported arch ${process.arch} (only ia32 embedded)`);
	}
	const buf = Buffer.from(NATIVE_IA32_BASE64, "base64");
	const dir = path.join(os.tmpdir(), "smtc-bridge");
	fs.mkdirSync(dir, { recursive: true });
	// Name the temp file by a content hash (not byte size): two different builds
	// can share the same size, and a size-based name would keep loading the stale
	// file. A hash guarantees new content lands in a new file and is loaded.
	const hash = crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16);
	const file = path.join(dir, `smtc-bridge-ia32-${hash}.node`);
	if (!fs.existsSync(file) || fs.statSync(file).size !== buf.length) {
		fs.writeFileSync(file, buf);
	}
	const req = createRequire(file);
	native = req(file) as SmtcNative;
	return native;
}

const MEDIA_FLAG = "--disable-features=MediaSessionService,HardwareMediaKeyHandling";

const loadElectron = (): any => createRequire(path.join(os.tmpdir(), "smtc-bridge", "resolver.js"))("electron");

const tidalContents = (): any => loadElectron().webContents.getAllWebContents().find((wc: any) => /tidal.com/.test(wc.getURL()));

// Chromium only publishes its own SMTC session because TIDAL's preload plays a
// silent looping <audio> (window.nativeInterface.audioHack). That element lives
// in the preload's isolated world (id 999), out of reach of the renderer, so the
// main process patches play/pause there: the first call on the silent element
// unloads it, Chromium loses its only player and drops its session, and ours
// stays the only one, with no launch flag and no restart.
const PRELOAD_WORLD = 999;

const SILENCE_HACK = `(() => {
	const proto = HTMLMediaElement.prototype;
	const state = proto.__tidalMediaControls ?? (proto.__tidalMediaControls = { play: proto.play, pause: proto.pause, silenced: [] });
	const isHack = (el) => el.__tmcSrc !== undefined || (String(el.src).startsWith("data:audio/mp3;base64,") && el.loop && el.volume === 0);
	const silence = (el) => {
		if (el.__tmcSrc !== undefined) return;
		el.__tmcSrc = el.src;
		state.pause.call(el);
		el.removeAttribute("src");
		el.load();
		state.silenced.push(el);
	};
	proto.play = function () {
		if (isHack(this)) {
			silence(this);
			return Promise.resolve();
		}
		return state.play.apply(this, arguments);
	};
	proto.pause = function () {
		if (isHack(this)) return silence(this);
		return state.pause.apply(this, arguments);
	};
	return true;
})()`;

const SILENCED_COUNT = `HTMLMediaElement.prototype.__tidalMediaControls?.silenced.length ?? 0`;

const RESTORE_HACK = `(() => {
	const proto = HTMLMediaElement.prototype;
	const state = proto.__tidalMediaControls;
	if (!state) return 0;
	proto.play = state.play;
	proto.pause = state.pause;
	for (const el of state.silenced) {
		el.src = el.__tmcSrc;
		delete el.__tmcSrc;
	}
	delete proto.__tidalMediaControls;
	return state.silenced.length;
})()`;

/** Removes Chromium's own SMTC session in place. ok=false means the hack was not where it is expected. */
export async function silenceChromiumSession(): Promise<{ ok: boolean; detail: string }> {
	try {
		const wc = tidalContents();
		if (!wc) return { ok: false, detail: "TIDAL window not found" };
		await wc.executeJavaScriptInIsolatedWorld(PRELOAD_WORLD, [{ code: SILENCE_HACK }]);
		// Going through TIDAL's own API reaches the element without knowing where the preload keeps it.
		await wc.executeJavaScript("window.nativeInterface?.audioHack?.pause?.()");
		const silenced = await wc.executeJavaScriptInIsolatedWorld(PRELOAD_WORLD, [{ code: SILENCED_COUNT }]);
		return silenced > 0 ? { ok: true, detail: "Chromium media session silenced in place" } : { ok: false, detail: "TIDAL's silent audio element was not found" };
	} catch (e) {
		return { ok: false, detail: String((e as Error)?.message ?? e) };
	}
}

/** Gives TIDAL its silent audio element back, for when the plugin unloads. */
export async function restoreChromiumSession(): Promise<number> {
	try {
		return (await tidalContents()?.executeJavaScriptInIsolatedWorld(PRELOAD_WORLD, [{ code: RESTORE_HACK }])) ?? 0;
	} catch {
		return 0;
	}
}

/**
 * Makes sure our SMTC session is the only one. Chromium's session is silenced in
 * place; only if that fails is TIDAL relaunched once with the launch flag that
 * disables Chromium's media session. Returns relaunching=true in that case
 * (caller should stop init).
 */
export async function ensureChromiumDisabled(): Promise<{ relaunching: boolean; reason: string }> {
	try {
		if (process.argv.some((a) => a.includes("MediaSessionService"))) {
			return { relaunching: false, reason: "flag already active" };
		}
		const silenced = await silenceChromiumSession();
		if (silenced.ok) return { relaunching: false, reason: silenced.detail };
		const electron: any = loadElectron();
		const args = process.argv.slice(1).filter((a) => !a.includes("MediaSessionService"));
		args.push(MEDIA_FLAG);
		electron.app.relaunch({ args });
		electron.app.exit(0);
		return { relaunching: true, reason: "relaunching with media flag" };
	} catch (e) {
		return { relaunching: false, reason: `could not relaunch: ${(e as Error)?.message ?? e}` };
	}
}

// --- Persistence: add the media flag to TIDAL's Squirrel autostart command so
// --- subsequent launches already carry it (no relaunch after the first time).
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

function readRunCommand(): string | null {
	try {
		const out = execFileSync("reg", ["query", RUN_KEY, "/v", "TIDAL"], { encoding: "utf8" });
		const m = out.match(/TIDAL\s+REG_SZ\s+(.+)/);
		return m ? m[1].trim() : null;
	} catch {
		return null;
	}
}

function writeRunCommand(value: string): void {
	execFileSync("reg", ["add", RUN_KEY, "/v", "TIDAL", "/t", "REG_SZ", "/d", value, "/f"]);
}

/** Add the media flag to TIDAL's autostart command (idempotent). */
export async function persistFlag(): Promise<{ ok: boolean; detail: string }> {
	try {
		const cur = readRunCommand();
		if (!cur) return { ok: false, detail: "TIDAL autostart entry not found" };
		if (cur.includes("MediaSessionService")) return { ok: true, detail: "already persisted" };
		let next: string;
		if (cur.includes('--process-start-args "')) {
			next = cur.replace(
				/(--process-start-args ")([^"]*)(")/,
				(_m, a: string, inner: string, c: string) => `${a}${inner} ${MEDIA_FLAG}${c}`,
			);
		} else {
			next = `${cur} --process-start-args "${MEDIA_FLAG}"`;
		}
		writeRunCommand(next);
		return { ok: true, detail: "persisted into autostart" };
	} catch (e) {
		return { ok: false, detail: String((e as Error)?.message ?? e) };
	}
}

/** Remove the media flag from TIDAL's autostart command. */
export async function unpersistFlag(): Promise<{ ok: boolean; detail: string }> {
	try {
		const cur = readRunCommand();
		if (!cur || !cur.includes("MediaSessionService")) {
			return { ok: true, detail: "nothing to remove" };
		}
		let next = cur.replace(/\s*--disable-features=MediaSessionService,HardwareMediaKeyHandling/g, "");
		next = next.replace(/\s*--process-start-args ""/g, "");
		writeRunCommand(next);
		return { ok: true, detail: "removed from autostart" };
	} catch (e) {
		return { ok: false, detail: String((e as Error)?.message ?? e) };
	}
}

export interface ArmResult {
	ok: boolean;
	message: string;
	hwnd: number;
	title: string;
}

export async function armTest(): Promise<ArmResult> {
	try {
		const n = load();
		const win = n.findOwnWindow();
		if (!win || !win.hwnd) {
			return { ok: false, message: "no visible titled window found", hwnd: 0, title: win?.title ?? "" };
		}
		const message = n.armShuffleRepeat(win.hwnd);
		return { ok: true, message, hwnd: Number(win.hwnd), title: String(win.title) };
	} catch (e: unknown) {
		const err = e as { stack?: string } | undefined;
		return { ok: false, message: String(err?.stack ?? e), hwnd: 0, title: "" };
	}
}

/** Drain control requests coming FROM Windows (flyout / media keys). */
export async function pollRequests(): Promise<{
	shuffle: boolean | null;
	repeat: number | null;
	button: string | null;
	position: number | null;
}> {
	try {
		return load().pollRequests();
	} catch {
		return { shuffle: null, repeat: null, button: null, position: null };
	}
}

/** Push TIDAL's current shuffle/repeat state onto the SMTC session. */
export async function pushState(shuffle: boolean, repeat: number): Promise<void> {
	try {
		const n = load();
		n.setShuffleState(shuffle);
		n.setRepeatState(repeat);
	} catch {
		/* ignore */
	}
}

export async function updateMetadata(
	title: string,
	artist: string,
	album: string,
	coverUrl: string,
	albumArtist: string,
	trackNumber: number,
	albumTrackCount: number,
	genre: string,
): Promise<void> {
	try {
		load().updateMetadata(title, artist, album, coverUrl, albumArtist, trackNumber, albumTrackCount, genre);
	} catch {
		/* ignore */
	}
}

export async function setPlaying(playing: boolean): Promise<void> {
	try {
		load().setPlaying(playing);
	} catch {
		/* ignore */
	}
}

export async function updateTimeline(positionSecs: number, durationSecs: number): Promise<void> {
	try {
		load().updateTimeline(positionSecs, durationSecs);
	} catch {
		/* ignore */
	}
}
