import { Buffer } from "node:buffer";
import { decode as decodePng, hasPngSignature } from "fast-png";
import { decode as decodeJpeg, encode as encodeJpeg } from "jpeg-js";

/** Spotify's 256 KB base64 payload limit allows 192 KB of JPEG bytes. */
export const COVER_MAX_BYTES = 192 * 1024;
export const COVER_INPUT_MAX_BYTES = 4 * 1024 * 1024;
const PNG_MAX_PIXELS = 4 * 1024 * 1024;

/** Accept raw base64 or an image data URL; Spotify always receives JPEG. */
export function prepareBase64Cover(input: string): string {
	// Bound the argument before making copies or decoding it.
	if (input.length > 4 * Math.ceil(COVER_INPUT_MAX_BYTES / 3) + 64) {
		throw new Error("image_base64 is too big: the input limit is 4 MB of image data.");
	}
	const dataUrl = /^data:(image\/(?:jpeg|png));base64,/i.exec(input);
	const encoded = (dataUrl ? input.slice(dataUrl[0].length) : input).replace(/\s/g, "");
	if (
		!encoded ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
		encoded.length % 4 === 1 ||
		(encoded.endsWith("=") && encoded.length % 4 !== 0)
	) {
		throw new Error("image_base64 must be valid base64 JPEG or PNG data (or an image data URL).");
	}
	const bytes = Buffer.from(encoded, "base64");
	if (bytes.length > COVER_INPUT_MAX_BYTES) {
		throw new Error("image_base64 is too big: the input limit is 4 MB of image data.");
	}
	const mediaType = hasPngSignature(bytes) ? "image/png" : "image/jpeg";
	if (dataUrl && dataUrl[1]?.toLowerCase() !== mediaType) {
		throw new Error("The image data URL's media type does not match its image data.");
	}
	return prepareCover(bytes);
}

/** Shared byte validation, PNG conversion and final Spotify payload limit. */
export function prepareCover(bytes: Uint8Array, validateJpeg = false): string {
	if (bytes.length > COVER_INPUT_MAX_BYTES) {
		throw new Error("Cover image is too big: the input limit is 4 MB of image data.");
	}
	let jpeg: Uint8Array;
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		if (bytes.length > COVER_MAX_BYTES)
			throw new Error("That JPEG is too big: Spotify caps covers at 192 KB.");
		if (validateJpeg) {
			try {
				decodeJpeg(bytes, {
					useTArray: true,
					tolerantDecoding: false,
					maxResolutionInMP: PNG_MAX_PIXELS / 1_000_000,
					maxMemoryUsageInMB: 64,
				});
			} catch {
				throw new Error(
					"The cover file contains an invalid JPEG or exceeds the 4 megapixel decoding limit.",
				);
			}
		}
		jpeg = bytes;
	} else if (hasPngSignature(bytes)) {
		jpeg = pngToJpeg(bytes);
	} else {
		throw new Error("Cover art must contain a JPEG or PNG image.");
	}
	if (jpeg.length > COVER_MAX_BYTES) {
		throw new Error(
			"That image is too big: Spotify caps covers at 192 KB of JPEG (256 KB base64). Use a smaller image.",
		);
	}
	return Buffer.from(jpeg).toString("base64");
}

function pngToJpeg(bytes: Uint8Array): Uint8Array {
	// Check IHDR before the decoder allocates pixel buffers.
	if (bytes.length < 33 || Buffer.from(bytes.subarray(12, 16)).toString("ascii") !== "IHDR") {
		throw new Error("Cover art contains an invalid PNG image.");
	}
	const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const width = header.getUint32(16);
	const height = header.getUint32(20);
	if (!width || !height || width * height > PNG_MAX_PIXELS) {
		throw new Error("PNG cover art must have positive dimensions and at most 4 megapixels.");
	}
	try {
		const png = decodePng(bytes, { checkCrc: true });
		const rgba = new Uint8Array(width * height * 4);
		const maxSample = 2 ** png.depth - 1;
		const rowBytes = Math.ceil((width * png.channels * png.depth) / 8);
		const sample = (pixel: number, channel: number): number => {
			if (png.depth >= 8) return png.data[pixel * png.channels + channel] ?? 0;
			const bit = (pixel % width) * png.depth;
			const byte = png.data[Math.floor(pixel / width) * rowBytes + (bit >> 3)] ?? 0;
			return (byte >> (8 - png.depth - (bit % 8))) & maxSample;
		};
		for (let pixel = 0; pixel < width * height; pixel++) {
			const first = sample(pixel, 0);
			const color = png.palette?.[first];
			if (png.palette && !color) throw new Error("Invalid PNG palette index");
			const gray = png.channels <= 2;
			const red = first;
			const green = gray ? first : sample(pixel, 1);
			const blue = gray ? first : sample(pixel, 2);
			const transparent =
				png.transparency &&
				png.transparency[0] === red &&
				(gray || (png.transparency[1] === green && png.transparency[2] === blue));
			const alpha = color
				? (color[3] ?? 255) / 255
				: transparent
					? 0
					: png.channels === 2 || png.channels === 4
						? sample(pixel, png.channels - 1) / maxSample
						: 1;
			const rgb = color ?? [
				(red * 255) / maxSample,
				(green * 255) / maxSample,
				(blue * 255) / maxSample,
			];
			for (let channel = 0; channel < 3; channel++) {
				// JPEG has no alpha channel. Composite transparency onto white.
				rgba[pixel * 4 + channel] = Math.round((rgb[channel] ?? 0) * alpha + 255 * (1 - alpha));
			}
			rgba[pixel * 4 + 3] = 255;
		}
		return encodeJpeg({ width, height, data: rgba }, 85).data;
	} catch {
		throw new Error("Cover art contains an invalid or unsupported PNG image.");
	}
}
