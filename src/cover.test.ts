import { Buffer } from "node:buffer";
import { encode as encodePng } from "fast-png";
import { decode as decodeJpeg } from "jpeg-js";
import { describe, expect, it } from "vitest";
import { COVER_MAX_BYTES, prepareBase64Cover } from "./cover";

describe("prepareBase64Cover", () => {
	it.each(["/9j/2Q==", "/9j/2Q", " /9j/\n2Q== ", "data:image/jpeg;base64,/9j/2Q=="])(
		"normalizes JPEG base64: %s",
		(input) => expect(prepareBase64Cover(input)).toBe("/9j/2Q=="),
	);

	it.each([
		{ channels: 1, data: [0], expected: [0, 0, 0] },
		{ channels: 2, data: [0, 128], expected: [127, 127, 127] },
		{ channels: 3, data: [255, 0, 0], expected: [255, 0, 0] },
		{ channels: 4, data: [255, 0, 0, 0], expected: [255, 255, 255] },
		{ channels: 4, data: [255, 0, 0, 128], expected: [255, 127, 127] },
	])(
		"converts $channels-channel PNGs and flattens transparency",
		({ channels, data, expected }) => {
			const png = encodePng({ width: 1, height: 1, channels, data: new Uint8Array(data) });
			const jpeg = Buffer.from(prepareBase64Cover(Buffer.from(png).toString("base64")), "base64");
			expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
			const decoded = decodeJpeg(jpeg, { useTArray: true });
			expect([decoded.width, decoded.height]).toEqual([1, 1]);
			for (let channel = 0; channel < 3; channel++) {
				expect(Math.abs((decoded.data[channel] ?? NaN) - (expected[channel] ?? NaN))).toBeLessThan(
					4,
				);
			}
		},
	);

	it("accepts PNG data URLs and converts 16-bit samples", () => {
		const png = encodePng({
			width: 1,
			height: 1,
			channels: 3,
			depth: 16,
			data: new Uint16Array([65535, 0, 0]),
		});
		const jpeg = prepareBase64Cover(`data:image/png;base64,${Buffer.from(png).toString("base64")}`);
		const decoded = decodeJpeg(Buffer.from(jpeg, "base64"), { useTArray: true });
		expect(decoded.data[0]).toBeGreaterThan(250);
		expect(decoded.data[1]).toBeLessThan(4);
	});

	it.each([
		"",
		"%%%%",
		"a",
		"/9j/2Q===",
		"hello=world",
		"data:image/gif;base64,R0lGODlh",
		"R0lGODlh",
	])("rejects invalid base64 or unsupported images: %s", (input) =>
		expect(() => prepareBase64Cover(input)).toThrow(/base64|JPEG or PNG/),
	);

	it("rejects data URL types that disagree with the bytes", () => {
		expect(() => prepareBase64Cover("data:image/png;base64,/9j/2Q==")).toThrow("does not match");
		const png = encodePng({ width: 1, height: 1, data: new Uint8Array(4) });
		expect(() =>
			prepareBase64Cover(`data:image/jpeg;base64,${Buffer.from(png).toString("base64")}`),
		).toThrow("does not match");
	});

	it("enforces the JPEG upload limit, including the exact boundary", () => {
		const jpeg = new Uint8Array(COVER_MAX_BYTES + 1);
		jpeg.set([0xff, 0xd8, 0xff]);
		expect(
			prepareBase64Cover(Buffer.from(jpeg.subarray(0, COVER_MAX_BYTES)).toString("base64")),
		).toHaveLength(256 * 1024);
		expect(() => prepareBase64Cover(Buffer.from(jpeg).toString("base64"))).toThrow("too big");
	});

	it("rejects oversized inputs before decoding", () => {
		expect(() => prepareBase64Cover("A".repeat(6 * 1024 * 1024))).toThrow("input limit is 4 MB");
	});

	it("rejects corrupt PNGs and excessive dimensions before conversion", () => {
		const png = encodePng({ width: 1, height: 1, data: new Uint8Array(4) });
		const corrupt = png.slice();
		corrupt[29] = (corrupt[29] ?? 0) ^ 0xff; // IHDR CRC
		expect(() => prepareBase64Cover(Buffer.from(corrupt).toString("base64"))).toThrow(
			"invalid or unsupported PNG",
		);
		new DataView(png.buffer, png.byteOffset).setUint32(16, 5 * 1024 * 1024);
		expect(() => prepareBase64Cover(Buffer.from(png).toString("base64"))).toThrow(
			"at most 4 megapixels",
		);
	});

	it("checks the upload size after PNG conversion", () => {
		// Deterministic noise compresses poorly as JPEG at the conversion quality.
		let seed = 1;
		const data = Uint8Array.from({ length: 512 * 512 * 3 }, () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
			return seed >>> 24;
		});
		const png = encodePng({ width: 512, height: 512, channels: 3, data });
		expect(() => prepareBase64Cover(Buffer.from(png).toString("base64"))).toThrow(
			"Spotify caps covers",
		);
	});
});
