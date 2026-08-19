import type { Settings } from "../types";

const ENCRYPTION_KEY = "nano_banana_salt_2026";

export function encryptApiKey(text: string): string {
	if (!text) return "";
	let result = "";
	for (let i = 0; i < text.length; i++) {
		const charCode = text.charCodeAt(i);
		const keyChar = ENCRYPTION_KEY.charCodeAt(i % ENCRYPTION_KEY.length);
		result += String.fromCharCode(charCode ^ keyChar);
	}
	return btoa(unescape(encodeURIComponent(result)));
}

export function decryptApiKey(cipherText: string): string {
	if (!cipherText) return "";
	try {
		const decoded = decodeURIComponent(escape(atob(cipherText)));
		let result = "";
		for (let i = 0; i < decoded.length; i++) {
			const charCode = decoded.charCodeAt(i);
			const keyChar = ENCRYPTION_KEY.charCodeAt(i % ENCRYPTION_KEY.length);
			result += String.fromCharCode(charCode ^ keyChar);
		}
		return result;
	} catch (_e) {
		return cipherText;
	}
}

const KEY_FIELDS = [
	"geminiApiKey",
	"openaiApiKey",
	"ollamaApiKey",
	"lmstudioApiKey",
	"customApiKey",
	"apiKey",
] as const;

export function encryptSettings(s: Settings): Settings {
	const out = { ...s };
	for (const field of KEY_FIELDS) {
		out[field] = encryptApiKey(s[field] || "");
	}
	return out;
}

export function decryptSettings<T extends Partial<Settings>>(s: T): T {
	const out = { ...s };
	for (const field of KEY_FIELDS) {
		out[field] = decryptApiKey(s[field] || "") as T[typeof field];
	}
	return out;
}
