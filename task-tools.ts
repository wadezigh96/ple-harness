// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Routes pi's read, write, edit, and bash tools to the task container through
 * the taskbridge Relay (TASK_RELAY_URL). The tools resolve relative paths and
 * run commands in the task's working directory (TASK_WORKDIR).
 */
import {
  type ExtensionAPI,
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
    defineTool,
} from '@earendil-works/pi-coding-agent';
import { Type } from "typebox";
import {readFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';

const RELAY = process.env.TASK_RELAY_URL ?? "";
const WORKDIR = process.env.TASK_WORKDIR ?? "/";
const MAX_EXEC_SEC = 600;
const IMAGES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

interface RelayResponse {
	ok?: boolean;
	error?: string;
	truncated?: boolean;
	size?: number;
	content_b64?: string;
	output?: string;
	timed_out?: boolean;
	exit_code: number;
}

function relay(route: string, body: object): Promise<RelayResponse> {
	const url = new URL(`${RELAY}/${route}`);
	const data = Buffer.from(JSON.stringify(body));
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				hostname: url.hostname,
				port: url.port,
				path: url.pathname,
				method: "POST",
				headers: { "Content-Type": "application/json", "Content-Length": data.length },
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => {
					try {
						const out = JSON.parse(Buffer.concat(chunks).toString() || "{}") as RelayResponse;
						if (res.statusCode !== 200) reject(new Error(out.error ?? `relay answered ${res.statusCode}`));
						else if (out.ok === false) reject(new Error(out.error));
						else resolve(out);
					} catch (err) {
						reject(err);
					}
				});
			},
		);
		req.on("error", reject);
		req.end(data);
	});
}

function quote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Wraps `tool` so relative paths (e.g., "../data.csv") resolve and commands
 * start in `workdir`.
 *
 * `pi` uses the cwd of the context passed to a tool (which defaults to pi's own
 * scratch directory), so the tool receives a derived context whose `cwd` is
 * `workdir`. `Object.create` preserves the context's other properties, which pi
 * reads lazily.
 */
// tslint:disable-next-line:no-any
export function inTask(tool: any, workdir: string): any {
	return {
		...tool,
		// tslint:disable-next-line:no-any
		execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: any) =>
			tool.execute(id, params, signal, onUpdate, ctx && Object.create(ctx, { cwd: { value: workdir } })),
	};
}

/**
 * Returns a bash call's time limit in seconds: pi's `timeout` when it is a
 * positive number (or numeric string), capped at `max`. Zero, a negative
 * number, or an omitted value returns `max`, since 0 represents "no limit" in
 * pi.
 */
export function execLimit(timeout: unknown, max: number): number {
	const seconds = typeof timeout === "string" && timeout.trim() !== "" ? Number(timeout) : timeout;
	const usable = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0;
	return usable ? Math.max(1, Math.ceil(Math.min(seconds, max))) : max;
}

/**
 * Formats `exec` output as shown by a bash call, appending a truncation notice
 * at the end when the evaluator cut the middle of the output.
 */
export function execOutput(output: string, truncated: boolean): string {
	const note = "\n[the output was over 100 KB, so its middle was cut; write it to a file and read that in parts]\n";
	return truncated ? output + note : output;
}

/**
 * Returns true if `p` is pi's own temporary log file holding a long command's
 * output (`<tmp>/pi-bash-<16 hex>.log`), which stays local to the harness.
 */
export function isLocalTemp(p: string, tmp: string): boolean {
	return path.dirname(p) === tmp && /^pi-[a-z]+-[0-9a-f]{16}\.log$/.test(path.basename(p));
}

/**
 * Registers taskbridge-backed read, write, edit, and bash tools on the pi
 * coding agent extension API.
 */
// tslint:disable-next-line:no-default-export
export default function registerTaskTools(pi: ExtensionAPI) {
	// pi saves a long command's output to a local temp file and points the model at it; reads of that file stay local.
	const isLocal = (p: string) => isLocalTemp(p, tmpdir());

	const readOp = async (p: string) => {
		if (isLocal(p)) return readFile(p);
		const r = await relay("read_file", { path: p });
		if (r.truncated) throw new Error(`${p} is ${r.size} bytes, over the 10 MB a read returns; use bash on it`);
		const buf = Buffer.from(r.content_b64 ?? "", "base64");
		// Image extensions pi can display (IMAGES) must NOT be blocked here:
// readOp throwing would blind the agent on drawing/screenshot tasks.
// detectImageMimeType routes them to pi's image path instead.
		if (/\.(xlsx|docx|pptx|pdf|zip|bmp|ico|gz|tar|7z|xz|zst|dwg|rvt|parquet|h5|mat|db|xls|doc|ppt|odt|tif|tiff|heic|mp4|mov|bin|exe|dll|so)$/i.test(p) || (!IMAGES[path.extname(p).toLowerCase()] && buf.subarray(0, 8192).includes(0))) {
			throw new Error(`${p} is a binary file (${buf.length} bytes); reading it raw would flood your context with garbage bytes. Extract its text or data with bash instead (for example python with zipfile/openpyxl for spreadsheets, pdftotext for PDFs, unzip -l for archives) and read the extracted text file.`);
		}
		return buf;
	};
	const writeOp = async (p: string, content: string) => {
		await relay("write_file", { path: p, content_b64: Buffer.from(content).toString("base64") });
	};
	// No separate access check: readOp and writeOp report a missing or unwritable file, one round trip fewer.
	const access = async () => {};
	// tslint:disable-next-line:no-any
	const register = (tool: any) => pi.registerTool(inTask(tool, WORKDIR));

	register(
		createReadToolDefinition(WORKDIR, {
			operations: {
				readFile: readOp,
				access,
				detectImageMimeType: async (p) => IMAGES[path.extname(p).toLowerCase()] ?? null,
			},
		}),
	);
	// The relay's write_file creates missing parent directories.
	register(createWriteToolDefinition(WORKDIR, { operations: { writeFile: writeOp, mkdir: async () => {} } }));
	register(createEditToolDefinition(WORKDIR, { operations: { readFile: readOp, writeFile: writeOp, access } }));
	register(
		createBashToolDefinition(WORKDIR, {
			operations: {
				exec: async (command, cwd, { onData, signal, timeout }) => {
					if (signal?.aborted) throw new Error("aborted");
					const limit = execLimit(timeout, MAX_EXEC_SEC);
					const run = relay("exec", { command: `cd ${quote(cwd)} || exit 1\n${command}`, timeout_sec: limit });
					// The relay cannot cancel an exec: an abort stops the wait, and the command runs on to its time limit.
					const abort = new Promise<never>((_, reject) =>
						signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
					);
					const r = await Promise.race([run, abort]);
					const output = execOutput(r.output ?? "", Boolean(r.truncated));
					if (output) onData(Buffer.from(output));
					if (r.timed_out) throw new Error(`timeout:${limit}`);
					return { exitCode: r.exit_code };
				},
			},
		}),
	);

// inspect_file: text extraction for task input files, so Stage 1 inventory is cheap.
// The extractor runs inside the task container through the relay exec route; it is
// written into the task workdir on first use. No new relay route is needed.
const INSPECT_PY_B64 = "aW1wb3J0IHN5czsgaW1wb3J0IG9zOyBpbXBvcnQgemlwZmlsZTsgaW1wb3J0IHpsaWI7IGltcG9ydCBiYXNlNjQ7IGltcG9ydCBzdWJwcm9jZXNzOyBpbXBvcnQgc2h1dGlsOyBpbXBvcnQgeG1sLmV0cmVlLkVsZW1lbnRUcmVlIGFzIEVUCmRlZiBjdXQodGV4dCwgbWF4X2NoYXJzKToKICAgIGlmIGxlbih0ZXh0KSA+IG1heF9jaGFyczoKICAgICAgICByZXR1cm4gdGV4dFs6bWF4X2NoYXJzXSArIGNocigxMCkgKyAnWy4uLiBvdXRwdXQgdHJ1bmNhdGVkIGF0ICcgKyBzdHIobWF4X2NoYXJzKSArICcgY2hhcnMgLi4uXScKICAgIHJldHVybiB0ZXh0CmRlZiBsb2NhbCh0YWcpOgogICAgcmV0dXJuIHRhZy5zcGxpdCgnfScpWy0xXQpkZWYgeGxzeF9vcGVucHl4bChwYXRoKToKICAgIGltcG9ydCBvcGVucHl4bAogICAgd2IgPSBvcGVucHl4bC5sb2FkX3dvcmtib29rKHBhdGgsIHJlYWRfb25seT1UcnVlLCBkYXRhX29ubHk9VHJ1ZSkKICAgIHBhcnRzID0gW10KICAgIGZvciB3cyBpbiB3Yi53b3Jrc2hlZXRzOgogICAgICAgIHBhcnRzLmFwcGVuZCgnU0hFRVQ6ICcgKyBzdHIod3MudGl0bGUpICsgJyBkaW1zICcgKyBzdHIod3MuZGltZW5zaW9ucykpCiAgICAgICAgbiA9IDAKICAgICAgICBmb3Igcm93IGluIHdzLml0ZXJfcm93cyh2YWx1ZXNfb25seT1UcnVlKToKICAgICAgICAgICAgdmFscyA9IFsnJyBpZiB2IGlzIE5vbmUgZWxzZSBzdHIodikgZm9yIHYgaW4gcm93XQogICAgICAgICAgICB3aGlsZSB2YWxzIGFuZCB2YWxzWy0xXSA9PSAnJzoKICAgICAgICAgICAgICAgIHZhbHMucG9wKCkKICAgICAgICAgICAgaWYgdmFsczoKICAgICAgICAgICAgICAgIHBhcnRzLmFwcGVuZCgnIHwgJy5qb2luKHZhbHMpKQogICAgICAgICAgICBuICs9IDEKICAgICAgICAgICAgaWYgbiA+PSAyMDA6CiAgICAgICAgICAgICAgICBwYXJ0cy5hcHBlbmQoJ1suLi4gbW9yZSByb3dzIGluIHRoaXMgc2hlZXQgLi4uXScpCiAgICAgICAgICAgICAgICBicmVhawogICAgcmV0dXJuIGNocigxMCkuam9pbihwYXJ0cykKZGVmIHhsc3hfc3RkbGliKHBhdGgpOgogICAgeiA9IHppcGZpbGUuWmlwRmlsZShwYXRoKQogICAgbmFtZXMgPSB6Lm5hbWVsaXN0KCkKICAgIHdieG1sID0gRVQuZnJvbXN0cmluZyh6LnJlYWQoJ3hsL3dvcmtib29rLnhtbCcpKQogICAgc2hlZXRzID0gW10KICAgIGZvciBlbCBpbiB3YnhtbC5pdGVyKCk6CiAgICAgICAgaWYgbG9jYWwoZWwudGFnKSA9PSAnc2hlZXQnOgogICAgICAgICAgICBzaGVldHMuYXBwZW5kKGVsLmdldCgnbmFtZScpKQogICAgc2hhcmVkID0gW10KICAgIGlmICd4bC9zaGFyZWRTdHJpbmdzLnhtbCcgaW4gbmFtZXM6CiAgICAgICAgc3htbCA9IEVULmZyb21zdHJpbmcoei5yZWFkKCd4bC9zaGFyZWRTdHJpbmdzLnhtbCcpKQogICAgICAgIGZvciBzaSBpbiBzeG1sLml0ZXIoKToKICAgICAgICAgICAgaWYgbG9jYWwoc2kudGFnKSA9PSAnc2knOgogICAgICAgICAgICAgICAgc2hhcmVkLmFwcGVuZCgnJy5qb2luKHQudGV4dCBvciAnJyBmb3IgdCBpbiBzaS5pdGVyKCkgaWYgbG9jYWwodC50YWcpID09ICd0JykpCiAgICBwYXJ0cyA9IFtdCiAgICBmb3IgaSwgc25hbWUgaW4gZW51bWVyYXRlKHNoZWV0cyk6CiAgICAgICAgcGFydHMuYXBwZW5kKCdTSEVFVDogJyArIHN0cihzbmFtZSkpCiAgICAgICAgZm5hbWUgPSAneGwvd29ya3NoZWV0cy9zaGVldCcgKyBzdHIoaSArIDEpICsgJy54bWwnCiAgICAgICAgaWYgZm5hbWUgbm90IGluIG5hbWVzOgogICAgICAgICAgICBwYXJ0cy5hcHBlbmQoJ1tzaGVldCBmaWxlIG5vdCBmb3VuZCBpbiBhcmNoaXZlXScpCiAgICAgICAgICAgIGNvbnRpbnVlCiAgICAgICAgd3htbCA9IEVULmZyb21zdHJpbmcoei5yZWFkKGZuYW1lKSkKICAgICAgICBuID0gMAogICAgICAgIGZvciByb3cgaW4gd3htbC5pdGVyKCk6CiAgICAgICAgICAgIGlmIGxvY2FsKHJvdy50YWcpICE9ICdyb3cnOgogICAgICAgICAgICAgICAgY29udGludWUKICAgICAgICAgICAgdmFscyA9IFtdCiAgICAgICAgICAgIGZvciBjIGluIHJvdzoKICAgICAgICAgICAgICAgIGlmIGxvY2FsKGMudGFnKSAhPSAnYyc6CiAgICAgICAgICAgICAgICAgICAgY29udGludWUKICAgICAgICAgICAgICAgIHQgPSBjLmdldCgndCcpCiAgICAgICAgICAgICAgICB2ID0gJycKICAgICAgICAgICAgICAgIGZvciBjaCBpbiBjOgogICAgICAgICAgICAgICAgICAgIGlmIGxvY2FsKGNoLnRhZykgPT0gJ3YnOgogICAgICAgICAgICAgICAgICAgICAgICB2ID0gY2gudGV4dCBvciAnJwogICAgICAgICAgICAgICAgICAgIGlmIGxvY2FsKGNoLnRhZykgPT0gJ2lzJzoKICAgICAgICAgICAgICAgICAgICAgICAgdiA9ICcnLmpvaW4odDIudGV4dCBvciAnJyBmb3IgdDIgaW4gY2guaXRlcigpIGlmIGxvY2FsKHQyLnRhZykgPT0gJ3QnKQogICAgICAgICAgICAgICAgaWYgdCA9PSAncycgYW5kIHYgIT0gJyc6CiAgICAgICAgICAgICAgICAgICAgdHJ5OgogICAgICAgICAgICAgICAgICAgICAgICB2ID0gc2hhcmVkW2ludCh2KV0KICAgICAgICAgICAgICAgICAgICBleGNlcHQgRXhjZXB0aW9uOgogICAgICAgICAgICAgICAgICAgICAgICBwYXNzCiAgICAgICAgICAgICAgICB2YWxzLmFwcGVuZCh2KQogICAgICAgICAgICB3aGlsZSB2YWxzIGFuZCB2YWxzWy0xXSA9PSAnJzoKICAgICAgICAgICAgICAgIHZhbHMucG9wKCkKICAgICAgICAgICAgaWYgdmFsczoKICAgICAgICAgICAgICAgIHBhcnRzLmFwcGVuZCgnIHwgJy5qb2luKHZhbHMpKQogICAgICAgICAgICBuICs9IDEKICAgICAgICAgICAgaWYgbiA+PSAyMDA6CiAgICAgICAgICAgICAgICBwYXJ0cy5hcHBlbmQoJ1suLi4gbW9yZSByb3dzIGluIHRoaXMgc2hlZXQgLi4uXScpCiAgICAgICAgICAgICAgICBicmVhawogICAgcmV0dXJuIGNocigxMCkuam9pbihwYXJ0cykKZGVmIHhsc3hfdGV4dChwYXRoKToKICAgIHRyeToKICAgICAgICByZXR1cm4geGxzeF9vcGVucHl4bChwYXRoKQogICAgZXhjZXB0IEV4Y2VwdGlvbjoKICAgICAgICByZXR1cm4geGxzeF9zdGRsaWIocGF0aCkKZGVmIHBkZl9weXBkZihwYXRoKToKICAgIHRyeToKICAgICAgICBpbXBvcnQgcHlwZGYKICAgICAgICByZWFkZXIgPSBweXBkZi5QZGZSZWFkZXIocGF0aCkKICAgIGV4Y2VwdCBFeGNlcHRpb246CiAgICAgICAgaW1wb3J0IFB5UERGMgogICAgICAgIHJlYWRlciA9IFB5UERGMi5QZGZSZWFkZXIocGF0aCkKICAgIHBhcnRzID0gW10KICAgIGZvciBpLCBwYWdlIGluIGVudW1lcmF0ZShyZWFkZXIucGFnZXMpOgogICAgICAgIGlmIGkgPj0gMTI6CiAgICAgICAgICAgIHBhcnRzLmFwcGVuZCgnWy4uLiBtb3JlIHBhZ2VzIC4uLl0nKQogICAgICAgICAgICBicmVhawogICAgICAgIHBhcnRzLmFwcGVuZCgnLS0tIHBhZ2UgJyArIHN0cihpICsgMSkgKyAnIC0tLScpCiAgICAgICAgcGFydHMuYXBwZW5kKHBhZ2UuZXh0cmFjdF90ZXh0KCkgb3IgJycpCiAgICByZXR1cm4gY2hyKDEwKS5qb2luKHBhcnRzKQpkZWYgcGRmX3N0cmVhbXMocGF0aCk6CiAgICBkYXRhID0gb3BlbihwYXRoLCAncmInKS5yZWFkKCkKICAgIHBhcnRzID0gW10KICAgIHN0YXJ0ID0gMAogICAgd2hpbGUgVHJ1ZToKICAgICAgICBzID0gZGF0YS5maW5kKGInc3RyZWFtJywgc3RhcnQpCiAgICAgICAgaWYgcyA8IDA6CiAgICAgICAgICAgIGJyZWFrCiAgICAgICAgZSA9IGRhdGEuZmluZChiJ2VuZHN0cmVhbScsIHMpCiAgICAgICAgaWYgZSA8IDA6CiAgICAgICAgICAgIGJyZWFrCiAgICAgICAgY2h1bmsgPSBkYXRhW3MgKyA2OmVdLmxzdHJpcChieXRlcyhbMTMsIDEwXSkpCiAgICAgICAgdHJ5OgogICAgICAgICAgICBjaHVuayA9IGJhc2U2NC5hODVkZWNvZGUoY2h1bmsuc3RyaXAoKS5yc3RyaXAoYnl0ZXMoWzEyNiwgNjJdKSkpCiAgICAgICAgZXhjZXB0IEV4Y2VwdGlvbjoKICAgICAgICAgICAgcGFzcwogICAgICAgIHRyeToKICAgICAgICAgICAgcmF3ID0gemxpYi5kZWNvbXByZXNzb2JqKCkuZGVjb21wcmVzcyhjaHVuaykKICAgICAgICBleGNlcHQgRXhjZXB0aW9uOgogICAgICAgICAgICBzdGFydCA9IGUgKyA5CiAgICAgICAgICAgIGNvbnRpbnVlCiAgICAgICAgYnVmID0gW10KICAgICAgICBqID0gMAogICAgICAgIHdoaWxlIGogPCBsZW4ocmF3KToKICAgICAgICAgICAgaWYgcmF3W2o6aiArIDFdID09IGInKCc6CiAgICAgICAgICAgICAgICBkZXB0aCA9IDEKICAgICAgICAgICAgICAgIGsgPSBqICsgMQogICAgICAgICAgICAgICAgdHh0ID0gYnl0ZWFycmF5KCkKICAgICAgICAgICAgICAgIHdoaWxlIGsgPCBsZW4ocmF3KSBhbmQgZGVwdGggPiAwOgogICAgICAgICAgICAgICAgICAgIGNoID0gcmF3W2s6ayArIDFdCiAgICAgICAgICAgICAgICAgICAgaWYgY2ggPT0gYnl0ZXMoWzkyXSk6CiAgICAgICAgICAgICAgICAgICAgICAgIGsgKz0gMgogICAgICAgICAgICAgICAgICAgICAgICBjb250aW51ZQogICAgICAgICAgICAgICAgICAgIGlmIGNoID09IGInKCc6CiAgICAgICAgICAgICAgICAgICAgICAgIGRlcHRoICs9IDEKICAgICAgICAgICAgICAgICAgICBpZiBjaCA9PSBiJyknOgogICAgICAgICAgICAgICAgICAgICAgICBkZXB0aCAtPSAxCiAgICAgICAgICAgICAgICAgICAgICAgIGlmIGRlcHRoID09IDA6CiAgICAgICAgICAgICAgICAgICAgICAgICAgICBicmVhawogICAgICAgICAgICAgICAgICAgIGlmIGRlcHRoID4gMDoKICAgICAgICAgICAgICAgICAgICAgICAgdHh0ICs9IGNoCiAgICAgICAgICAgICAgICAgICAgayArPSAxCiAgICAgICAgICAgICAgICBidWYuYXBwZW5kKGJ5dGVzKHR4dCkuZGVjb2RlKCd1dGYtOCcsICdyZXBsYWNlJykpCiAgICAgICAgICAgICAgICBqID0gayArIDEKICAgICAgICAgICAgZWxzZToKICAgICAgICAgICAgICAgIGogKz0gMQogICAgICAgIGlmIGJ1ZjoKICAgICAgICAgICAgcGFydHMuYXBwZW5kKCcgJy5qb2luKGJ1ZikpCiAgICAgICAgc3RhcnQgPSBlICsgOQogICAgcmV0dXJuIGNocigxMCkuam9pbihwYXJ0cykKZGVmIHBkZl90ZXh0KHBhdGgpOgogICAgdHJ5OgogICAgICAgIHJldHVybiBwZGZfcHlwZGYocGF0aCkKICAgIGV4Y2VwdCBFeGNlcHRpb246CiAgICAgICAgcGFzcwogICAgaWYgc2h1dGlsLndoaWNoKCdwZGZ0b3RleHQnKToKICAgICAgICB0cnk6CiAgICAgICAgICAgIHIgPSBzdWJwcm9jZXNzLnJ1bihbJ3BkZnRvdGV4dCcsICctbGF5b3V0JywgcGF0aCwgJy0nXSwgY2FwdHVyZV9vdXRwdXQ9VHJ1ZSwgdGltZW91dD0xMjApCiAgICAgICAgICAgIGlmIHIucmV0dXJuY29kZSA9PSAwOgogICAgICAgICAgICAgICAgcmV0dXJuIHIuc3Rkb3V0LmRlY29kZSgndXRmLTgnLCAncmVwbGFjZScpCiAgICAgICAgZXhjZXB0IEV4Y2VwdGlvbjoKICAgICAgICAgICAgcGFzcwogICAgcmV0dXJuIHBkZl9zdHJlYW1zKHBhdGgpCmRlZiBkb2N4X3RleHQocGF0aCk6CiAgICB6ID0gemlwZmlsZS5aaXBGaWxlKHBhdGgpCiAgICB4bWwgPSBFVC5mcm9tc3RyaW5nKHoucmVhZCgnd29yZC9kb2N1bWVudC54bWwnKSkKICAgIHBhcnRzID0gW10KICAgIGZvciBlbCBpbiB4bWwuaXRlcigpOgogICAgICAgIGlmIGxvY2FsKGVsLnRhZykgPT0gJ3AnOgogICAgICAgICAgICBwYXJ0cy5hcHBlbmQoJycuam9pbih0LnRleHQgb3IgJycgZm9yIHQgaW4gZWwuaXRlcigpIGlmIGxvY2FsKHQudGFnKSA9PSAndCcpKQogICAgcmV0dXJuIGNocigxMCkuam9pbihwYXJ0cykKZGVmIGlmY190ZXh0KHBhdGgsIG1heF9jaGFycyk6CiAgICB0ZXh0ID0gb3BlbihwYXRoLCAncicsIGVuY29kaW5nPSd1dGYtOCcsIGVycm9ycz0ncmVwbGFjZScpLnJlYWQoKQogICAgbGluZXMgPSB0ZXh0LnNwbGl0KGNocigxMCkpCiAgICBjb3VudHMgPSB7fQogICAgZm9yIGxuIGluIGxpbmVzOgogICAgICAgIGlmIGxuLnN0YXJ0c3dpdGgoJyMnKToKICAgICAgICAgICAgZXEgPSBsbi5maW5kKCc9JykKICAgICAgICAgICAgaWYgZXEgPiAwOgogICAgICAgICAgICAgICAgcmVzdCA9IGxuW2VxICsgMTpdLnN0cmlwKCkKICAgICAgICAgICAgICAgIHBhciA9IHJlc3QuZmluZCgnKCcpCiAgICAgICAgICAgICAgICB0eXAgPSByZXN0WzpwYXJdIGlmIHBhciA+IDAgZWxzZSByZXN0CiAgICAgICAgICAgICAgICBjb3VudHNbdHlwXSA9IGNvdW50cy5nZXQodHlwLCAwKSArIDEKICAgIHRvcCA9IHNvcnRlZChjb3VudHMuaXRlbXMoKSwga2V5PWxhbWJkYSBrdjoga3ZbMV0sIHJldmVyc2U9VHJ1ZSlbOjE1XQogICAgcGFydHMgPSBbJ0xJTkVTOiAnICsgc3RyKGxlbihsaW5lcykpLCAnVE9QIEVOVElUWSBUWVBFUzonXQogICAgZm9yIHR5cCwgbiBpbiB0b3A6CiAgICAgICAgcGFydHMuYXBwZW5kKCcgICcgKyB0eXAgKyAnOiAnICsgc3RyKG4pKQogICAgcGFydHMuYXBwZW5kKCctLS0gZmlyc3QgNDAgbGluZXMgLS0tJykKICAgIHBhcnRzLmV4dGVuZChsaW5lc1s6NDBdKQogICAgcmV0dXJuIGN1dChjaHIoMTApLmpvaW4ocGFydHMpLCBtYXhfY2hhcnMpCmRlZiBwbHlfdGV4dChwYXRoLCBtYXhfY2hhcnMpOgogICAgZGF0YSA9IG9wZW4ocGF0aCwgJ3JiJykucmVhZCgpCiAgICBoZWFkX2VuZCA9IGRhdGEuZmluZChiJ2VuZF9oZWFkZXInKQogICAgaWYgaGVhZF9lbmQgPCAwOgogICAgICAgIHJldHVybiBjdXQoZGF0YVs6MjAwMF0uZGVjb2RlKCd1dGYtOCcsICdyZXBsYWNlJyksIG1heF9jaGFycykKICAgIGhlYWRlciA9IGRhdGFbOmhlYWRfZW5kICsgMTBdLmRlY29kZSgndXRmLTgnLCAncmVwbGFjZScpCiAgICBpc19hc2NpaSA9ICdmb3JtYXQgYXNjaWknIGluIGhlYWRlcgogICAgcGFydHMgPSBbJ0hFQURFUjonLCBoZWFkZXJdCiAgICBpZiBpc19hc2NpaToKICAgICAgICByZXN0ID0gZGF0YVtoZWFkX2VuZCArIDEwOl0uZGVjb2RlKCd1dGYtOCcsICdyZXBsYWNlJykKICAgICAgICBwYXJ0cy5hcHBlbmQoJy0tLSBmaXJzdCAyNSBkYXRhIGxpbmVzIC0tLScpCiAgICAgICAgcGFydHMuZXh0ZW5kKHJlc3Quc3BsaXQoY2hyKDEwKSlbOjI1XSkKICAgIGVsc2U6CiAgICAgICAgcGFydHMuYXBwZW5kKCdbYmluYXJ5IFBMWSBkYXRhIGFmdGVyIGhlYWRlcl0nKQogICAgcmV0dXJuIGN1dChjaHIoMTApLmpvaW4ocGFydHMpLCBtYXhfY2hhcnMpCmRlZiBkeGZfdGV4dChwYXRoLCBtYXhfY2hhcnMpOgogICAgdGV4dCA9IG9wZW4ocGF0aCwgJ3InLCBlbmNvZGluZz0ndXRmLTgnLCBlcnJvcnM9J3JlcGxhY2UnKS5yZWFkKCkKICAgIGxpbmVzID0gdGV4dC5zcGxpdChjaHIoMTApKQogICAgcGFydHMgPSBbJ0xJTkVTOiAnICsgc3RyKGxlbihsaW5lcykpXQogICAgZm9yIGVudCBpbiBbJ0xJTkUnLCAnTFdQT0xZTElORScsICdQT0xZTElORScsICdJTlNFUlQnLCAnVEVYVCcsICdNVEVYVCcsICdDSVJDTEUnLCAnQVJDJywgJ0RJTUVOU0lPTicsICdIQVRDSCcsICdQT0lOVCddOgogICAgICAgIHBhcnRzLmFwcGVuZCgnICAnICsgZW50ICsgJzogJyArIHN0cihsaW5lcy5jb3VudChlbnQpKSkKICAgIHBhcnRzLmFwcGVuZCgnLS0tIGZpcnN0IDYwIGxpbmVzIC0tLScpCiAgICBwYXJ0cy5leHRlbmQobGluZXNbOjYwXSkKICAgIHJldHVybiBjdXQoY2hyKDEwKS5qb2luKHBhcnRzKSwgbWF4X2NoYXJzKQpkZWYgbWFpbigpOgogICAgcGF0aCA9IHN5cy5hcmd2WzFdCiAgICBpZiBub3Qgb3MucGF0aC5leGlzdHMocGF0aCk6CiAgICAgICAgcHJpbnQoJ0ZJTEUgTk9UIEZPVU5EOiAnICsgcGF0aCkKICAgICAgICByZXR1cm4KICAgIG1heF9jaGFycyA9IGludChzeXMuYXJndlsyXSkgaWYgbGVuKHN5cy5hcmd2KSA+IDIgZWxzZSAyMDAwMAogICAgc2l6ZSA9IG9zLnBhdGguZ2V0c2l6ZShwYXRoKQogICAgZXh0ID0gb3MucGF0aC5zcGxpdGV4dChwYXRoKVsxXS5sb3dlcigpCiAgICBoZWFkID0gJ0ZJTEU6ICcgKyBwYXRoICsgJyAoJyArIHN0cihzaXplKSArICcgYnl0ZXMsICcgKyBleHQgKyAnKScKICAgIHRyeToKICAgICAgICBpZiBleHQgPT0gJy54bHN4JzoKICAgICAgICAgICAgYm9keSA9IGN1dCh4bHN4X3RleHQocGF0aCksIG1heF9jaGFycykKICAgICAgICBlbGlmIGV4dCA9PSAnLnBkZic6CiAgICAgICAgICAgIGJvZHkgPSBjdXQocGRmX3RleHQocGF0aCksIG1heF9jaGFycykKICAgICAgICBlbGlmIGV4dCA9PSAnLmRvY3gnOgogICAgICAgICAgICBib2R5ID0gY3V0KGRvY3hfdGV4dChwYXRoKSwgbWF4X2NoYXJzKQogICAgICAgIGVsaWYgZXh0ID09ICcuaWZjJzoKICAgICAgICAgICAgYm9keSA9IGlmY190ZXh0KHBhdGgsIG1heF9jaGFycykKICAgICAgICBlbGlmIGV4dCA9PSAnLnBseSc6CiAgICAgICAgICAgIGJvZHkgPSBwbHlfdGV4dChwYXRoLCBtYXhfY2hhcnMpCiAgICAgICAgZWxpZiBleHQgPT0gJy5keGYnOgogICAgICAgICAgICBib2R5ID0gZHhmX3RleHQocGF0aCwgbWF4X2NoYXJzKQogICAgICAgIGVsaWYgZXh0IGluICgnLmNzdicsICcudHN2JywgJy50eHQnLCAnLm1kJywgJy50b21sJywgJy54bWwnLCAnLmpzb24nLCAnLnB5JywgJy5jZmcnLCAnLmluaScpOgogICAgICAgICAgICBib2R5ID0gY3V0KG9wZW4ocGF0aCwgJ3InLCBlbmNvZGluZz0ndXRmLTgnLCBlcnJvcnM9J3JlcGxhY2UnKS5yZWFkKCksIG1heF9jaGFycykKICAgICAgICBlbGlmIGV4dCA9PSAnLnppcCc6CiAgICAgICAgICAgIHogPSB6aXBmaWxlLlppcEZpbGUocGF0aCkKICAgICAgICAgICAgYm9keSA9ICdaSVAgTUVNQkVSUzonICsgY2hyKDEwKSArIGNocigxMCkuam9pbih6Lm5hbWVsaXN0KCkpCiAgICAgICAgZWxzZToKICAgICAgICAgICAgZGF0YSA9IG9wZW4ocGF0aCwgJ3JiJykucmVhZCgpCiAgICAgICAgICAgIHRyeToKICAgICAgICAgICAgICAgIGJvZHkgPSBjdXQoZGF0YS5kZWNvZGUoJ3V0Zi04JyksIG1heF9jaGFycykKICAgICAgICAgICAgZXhjZXB0IEV4Y2VwdGlvbjoKICAgICAgICAgICAgICAgIGJvZHkgPSAnW2JpbmFyeSBmaWxlLCBubyB0ZXh0IGV4dHJhY3Rpb247ICcgKyBzdHIoc2l6ZSkgKyAnIGJ5dGVzXScKICAgIGV4Y2VwdCBFeGNlcHRpb24gYXMgZToKICAgICAgICBib2R5ID0gJ1tleHRyYWN0aW9uIGZhaWxlZDogJyArIHN0cihlKSArICddJwogICAgc3lzLnN0ZG91dC53cml0ZShoZWFkICsgY2hyKDEwKSArIGJvZHkgKyBjaHIoMTApKQptYWluKCkK";
register(
    defineTool({
        name: "inspect_file",
        description: "Extract readable text from one task input file. Use it instead of opening binary files with read: xlsx sheets and rows, PDF text, csv/text passthrough, IFC entity summary, PLY header and summary. Returns up to max_chars characters of text.",
        parameters: Type.Object({
            path: Type.String({ description: "Path to the file, relative to the task working directory." }),
            max_chars: Type.Optional(Type.Number({ description: "Maximum characters of extracted text to return (default 20000)." })),
        }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
            const target = params.path;
            // Clamp: unvalidated max_chars (huge/float/negative) could defeat
            // the cap or crash the extractor's int() parse.
            const rawMax = Number(params.max_chars ?? 20000);
            const maxChars = Number.isFinite(rawMax)
                ? Math.min(100000, Math.max(1000, Math.floor(rawMax)))
                : 20000;
            const helper = ".inspect_file.py";
            const written = await relay("write_file", { path: helper, content_b64: INSPECT_PY_B64 });
            if (!written.ok) throw new Error(written.error ?? "inspect_file: could not write helper script");
            const cmd = "cd " + quote(ctx.cwd) + " || exit 1\npython3 " + helper + " " + quote(target) + " " + String(maxChars);
            const r = await relay("exec", { command: cmd, timeout_sec: 120 });
            if (!r.ok) throw new Error(r.error ?? "inspect_file failed");
            if (r.exit_code !== 0) throw new Error("inspect_file: extractor exited " + String(r.exit_code) + ": " + (r.output ?? ""));
            return { content: [{ type: "text", text: r.output ?? "" }] };
        },
    }),
);
	pi.on("before_agent_start", (event) => {
		event.systemPromptOptions.cwd = WORKDIR;
	});
}
