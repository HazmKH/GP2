/*
 * Local-first, end-to-end encrypted messaging.
 *
 * Source of truth is IndexedDB on this device:
 *   - messages: every message, with plaintext only ever stored locally
 *   - contacts: cached peer identities (username + public key)
 *   - meta: this device's key pair and the relay sync cursor
 *
 * The Worker is only a temporary relay for ciphertext. Outgoing messages are
 * written locally first, then encrypted and posted; incoming envelopes are
 * fetched, decrypted, saved locally, and deleted from the relay.
 */
(() => {
	"use strict";

	const DB_NAME = "localfirst-messaging";
	const DB_VERSION = 1;
	const STORE_MESSAGES = "messages";
	const STORE_META = "meta";
	const STORE_CONTACTS = "contacts";
	const MAX_MESSAGE_LENGTH = 4000;
	const POLL_INTERVAL_MS = 5000;
	const MAX_DELIVERY_ATTEMPTS = 5;

	const currentUserId = Number(localStorage.getItem("userId") || "0");
	const currentUsername = localStorage.getItem("username") || "";

	let db = null;
	let identity = null; // { privateKey, publicKey } as base64
	let syncing = false;

	// IndexedDB is shared by every account that logs in on this origin. Keep
	// keys, cursors and messages separated by account id.
	const activePeerKey = "msgActivePeer:" + currentUserId;
	let activePeerId = Number(localStorage.getItem(activePeerKey) || "0");

	function metaKey(name) {
		return name + ":" + currentUserId;
	}


	const el = {
		banner: document.getElementById("banner"),
		syncStatus: document.getElementById("sync-status"),
		userChip: document.getElementById("user-chip"),
		newChatForm: document.getElementById("new-chat-form"),
		newChatUsername: document.getElementById("new-chat-username"),
		newChatError: document.getElementById("new-chat-error"),
		conversationList: document.getElementById("conversation-list"),
		conversationCount: document.getElementById("conversation-count"),
		threadHeader: document.getElementById("thread-header"),
		thread: document.getElementById("thread"),
		composer: document.getElementById("composer"),
		msgInput: document.getElementById("msg-input"),
		charCount: document.getElementById("char-count"),
		sendBtn: document.getElementById("send-btn"),
		composerError: document.getElementById("composer-error"),
		backupBtn: document.getElementById("backup-btn"),
		restoreBtn: document.getElementById("restore-btn"),
		restoreFile: document.getElementById("restore-file"),
	};

	// ---------- small utilities ----------

	function bytesToBase64(bytes) {
		let binary = "";
		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
		}
		return btoa(binary);
	}

	function base64ToBytes(value) {
		const binary = atob(value);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes;
	}

	function conversationId(a, b) {
		return [Number(a), Number(b)].sort((x, y) => x - y).join(":");
	}

	function formatTime(iso) {
		const date = new Date(iso);
		const today = new Date();
		if (date.toDateString() === today.toDateString()) {
			return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
		}
		return date.toLocaleDateString();
	}

	function showBanner(text, type = "error") {
		el.banner.textContent = text;
		el.banner.className = "msg-banner " + type;
		el.banner.hidden = false;
	}

	function hideBanner() {
		el.banner.hidden = true;
	}

	function showComposerError(text) {
		el.composerError.textContent = text;
		el.composerError.className = "message error";
		el.composerError.hidden = false;
	}

	function hideComposerError() {
		el.composerError.hidden = true;
	}

	// ---------- IndexedDB ----------

	function openDb() {
		return new Promise((resolve, reject) => {
			const request = indexedDB.open(DB_NAME, DB_VERSION);
			request.onupgradeneeded = () => {
				const database = request.result;
				if (!database.objectStoreNames.contains(STORE_MESSAGES)) {
					const store = database.createObjectStore(STORE_MESSAGES, { keyPath: "id" });
					store.createIndex("byConversation", "conversationId");
					store.createIndex("byCreatedAt", "createdAt");
				}
				if (!database.objectStoreNames.contains(STORE_META)) {
					database.createObjectStore(STORE_META, { keyPath: "key" });
				}
				if (!database.objectStoreNames.contains(STORE_CONTACTS)) {
					database.createObjectStore(STORE_CONTACTS, { keyPath: "userId" });
				}
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	}

	function requestResult(request) {
		return new Promise((resolve, reject) => {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	}

	function transactionDone(transaction) {
		return new Promise((resolve, reject) => {
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => reject(transaction.error);
			transaction.onabort = () => reject(transaction.error);
		});
	}

	async function idbGet(store, key) {
		return requestResult(db.transaction(store, "readonly").objectStore(store).get(key));
	}

	async function idbPut(store, value) {
		const transaction = db.transaction(store, "readwrite");
		const done = transactionDone(transaction);
		transaction.objectStore(store).put(value);
		await done;
		return value;
	}

	async function idbAll(store) {
		return requestResult(db.transaction(store, "readonly").objectStore(store).getAll());
	}

	async function idbByIndex(store, index, value) {
		return requestResult(
			db.transaction(store, "readonly").objectStore(store).index(index).getAll(value)
		);
	}

	// ---------- identity and encryption ----------

	async function loadIdentity() {
		const privateRecord = await idbGet(STORE_META, metaKey("privateKey"));
		const publicRecord = await idbGet(STORE_META, metaKey("publicKey"));

		if (privateRecord?.value && publicRecord?.value) {
			identity = { privateKey: privateRecord.value, publicKey: publicRecord.value };
			return;
		}

		// ECDH P-256. The private key never leaves this device (except in an
		// explicit backup file chosen by the user).
		const pair = await crypto.subtle.generateKey(
			{ name: "ECDH", namedCurve: "P-256" },
			true,
			["deriveBits"]
		);
		const publicKey = bytesToBase64(
			new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey))
		);
		const privateKey = bytesToBase64(
			new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))
		);

		await idbPut(STORE_META, { key: metaKey("privateKey"), value: privateKey });
		await idbPut(STORE_META, { key: metaKey("publicKey"), value: publicKey });
		await idbPut(STORE_META, { key: metaKey("keyPublished"), value: false });
		identity = { privateKey, publicKey };
	}

	async function deriveSharedKey(privateKeyB64, publicKeyB64) {
		const privateKey = await crypto.subtle.importKey(
			"pkcs8",
			base64ToBytes(privateKeyB64),
			{ name: "ECDH", namedCurve: "P-256" },
			false,
			["deriveBits"]
		);
		const publicKey = await crypto.subtle.importKey(
			"spki",
			base64ToBytes(publicKeyB64),
			{ name: "ECDH", namedCurve: "P-256" },
			false,
			[]
		);
		const sharedBits = await crypto.subtle.deriveBits(
			{ name: "ECDH", public: publicKey },
			privateKey,
			256
		);
		const digest = await crypto.subtle.digest("SHA-256", sharedBits);
		return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
			"encrypt",
			"decrypt",
		]);
	}

	async function encryptText(text, key) {
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const payload = new TextEncoder().encode(JSON.stringify({ v: 1, text }));
		const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, payload);
		return {
			iv: bytesToBase64(iv),
			ciphertext: bytesToBase64(new Uint8Array(encrypted)),
		};
	}

	async function decryptText(ciphertext, iv, key) {
		const decrypted = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: base64ToBytes(iv) },
			key,
			base64ToBytes(ciphertext)
		);
		const payload = JSON.parse(new TextDecoder().decode(decrypted));
		if (!payload || payload.v !== 1 || typeof payload.text !== "string") {
			throw new Error("Unsupported message format.");
		}
		return payload.text;
	}

	// ---------- server relay (ciphertext only) ----------

	async function api(path, options = {}) {
		let response;
		try {
			response = await fetch(path, { credentials: "include", ...options });
		} catch {
			throw new Error("Network unavailable. Messages stay saved on this device.");
		}

		let data = null;
		try {
			data = await response.json();
		} catch {
			// handled below
		}

		if (!response.ok) {
			if (response.status === 401) {
				location.href = "/login.html";
				throw new Error("Session expired.");
			}
			const error = new Error((data && data.error) || `Request failed (${response.status})`);
			error.status = response.status;
			throw error;
		}
		return data;
	}

	function apiJson(path, method, body) {
		return api(path, {
			method,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function ensureKeyPublished() {
		const flag = await idbGet(STORE_META, metaKey("keyPublished"));
		if (flag?.value === true) return true;

		try {
			await apiJson("/api/keys", "POST", { publicKey: identity.publicKey });
			await idbPut(STORE_META, { key: metaKey("keyPublished"), value: true });
			hideBanner();
			return true;
		} catch (error) {
			showBanner(error.message || "Could not register your messaging key.");
			return false;
		}
	}

	async function getContact(userId) {
		const cached = await idbGet(STORE_CONTACTS, userId);
		if (cached?.publicKey) return cached;

		const data = await api(`/api/keys/${userId}`);
		const contact = {
			userId,
			username: data.user.username,
			publicKey: data.publicKey,
		};
		await idbPut(STORE_CONTACTS, contact);
		return contact;
	}

	// ---------- sending / receiving ----------

	async function sendMessage(text) {
		const peer = await getContact(activePeerId);
		const id = crypto.randomUUID();
		const message = {
			id, // also used as the relay's idempotency key
			ownerId: currentUserId,
			conversationId: conversationId(currentUserId, activePeerId),
			senderId: currentUserId,
			recipientId: activePeerId,
			peerName: peer.username,
			body: text,
			createdAt: new Date().toISOString(),
			direction: "out",
			status: "sending",
			attempts: 0,
			remoteId: null,
			error: null,
		};

		// Local-first: visible and persisted before any network call.
		await idbPut(STORE_MESSAGES, message);
		await renderConversations();
		await renderThread();

		await deliverMessage(message);
		if (message.status === "failed") {
			throw new Error(message.error || "Could not send. The message is saved on this device.");
		}
	}

	/** Encrypt and relay one locally stored message. Safe to call repeatedly. */
	async function deliverMessage(message) {
		message.attempts = (message.attempts || 0) + 1;
		message.status = "sending";
		await idbPut(STORE_MESSAGES, message);
		await renderThread();

		try {
			const peer = await getContact(message.recipientId);
			const key = await deriveSharedKey(identity.privateKey, peer.publicKey);
			const { ciphertext, iv } = await encryptText(message.body, key);
			const result = await apiJson("/api/messages", "POST", {
				recipientId: message.recipientId,
				clientId: message.id,
				ciphertext,
				iv,
			});
			message.status = "sent";
			message.remoteId = result.id;
			message.error = null;
		} catch (error) {
			message.status = "failed";
			message.error = error.message;
		}

		await idbPut(STORE_MESSAGES, message);
		await renderThread();
	}

	async function retryPendingMessages() {
		const all = await idbAll(STORE_MESSAGES);
		const pending = all.filter(
			(message) =>
				message.ownerId === currentUserId &&
				message.direction === "out" &&
				(message.status === "sending" || message.status === "failed") &&
				(message.attempts || 0) < MAX_DELIVERY_ATTEMPTS
		);
		for (const message of pending) {
			await deliverMessage(message);
		}
	}

	async function pollIncomingMessages() {
		const cursor = await idbGet(STORE_META, metaKey("syncCursor"));
		const since = cursor?.value || "0";
		const data = await api(`/api/messages?since=${encodeURIComponent(since)}&limit=50`);
		let changed = false;

		for (const envelope of data.messages) {
			let peer;
			try {
				peer = await getContact(envelope.senderId);
			} catch (error) {
				// Transient lookup problem: leave the cursor alone and retry later.
				console.error("Could not load sender", error);
				break;
			}

			let body;
			try {
				const key = await deriveSharedKey(identity.privateKey, peer.publicKey);
				body = await decryptText(envelope.ciphertext, envelope.iv, key);
			} catch (error) {
				// Unreadable with this key (e.g. restored from a different backup).
				// Drop the relay copy so it cannot block later messages.
				console.error("Could not decrypt message", error);
				showBanner("Skipped a message that could not be decrypted with your current key.");
				await api(`/api/messages/${envelope.id}`, { method: "DELETE" }).catch(() => {});
				await idbPut(STORE_META, { key: metaKey("syncCursor"), value: envelope.id });
				continue;
			}

			const message = {
				id: envelope.clientId,
				ownerId: currentUserId,
				conversationId: conversationId(currentUserId, envelope.senderId),
				senderId: envelope.senderId,
				recipientId: currentUserId,
				peerName: peer.username,
				body,
				createdAt: envelope.createdAt,
				direction: "in",
				status: "delivered",
				remoteId: envelope.id,
				attempts: 0,
				error: null,
			};

			// Save locally first; only then remove the encrypted relay copy.
			// A 404 here just means another tab already removed it.
			await idbPut(STORE_MESSAGES, message);
			await api(`/api/messages/${envelope.id}`, { method: "DELETE" }).catch(() => {});
			await idbPut(STORE_META, { key: metaKey("syncCursor"), value: envelope.id });
			changed = true;
		}

		if (changed) {
			await renderConversations();
			await renderThread();
		}
	}

	async function sync() {
		if (syncing) return;
		syncing = true;
		el.syncStatus.textContent = "Syncing…";

		try {
			if (!(await ensureKeyPublished())) {
				el.syncStatus.textContent = "Key not registered";
				return;
			}
			await retryPendingMessages();
			await pollIncomingMessages();
			el.syncStatus.textContent =
				"Saved locally · " +
				new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
		} catch (error) {
			console.error("Sync failed", error);
			el.syncStatus.textContent = "Offline · will retry";
		} finally {
			syncing = false;
		}
	}

	// ---------- rendering ----------

	async function renderConversations() {
		const all = await idbAll(STORE_MESSAGES);
		const latest = new Map();

		for (const message of all) {
			if (message.ownerId !== currentUserId) continue;
			const peerId = message.direction === "out" ? message.recipientId : message.senderId;
			const current = latest.get(peerId);
			if (!current || message.createdAt > current.createdAt) {
				latest.set(peerId, {
					peerId,
					name: message.peerName || "Unknown",
					preview:
						message.direction === "out" && message.status === "failed"
							? "⚠ " + message.body
							: message.body,
					createdAt: message.createdAt,
				});
			}
		}

		const conversations = Array.from(latest.values()).sort((a, b) =>
			b.createdAt.localeCompare(a.createdAt)
		);
		el.conversationCount.textContent = conversations.length
			? `(${conversations.length})`
			: "";
		el.conversationList.replaceChildren();

		if (conversations.length === 0) {
			const hint = document.createElement("p");
			hint.className = "conversation-empty";
			hint.textContent = "No conversations on this device yet. Start one above.";
			el.conversationList.appendChild(hint);
			return;
		}

		for (const conversation of conversations) {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "conversation";
			button.classList.toggle("active", conversation.peerId === activePeerId);
			button.dataset.peerId = String(conversation.peerId);
			button.dataset.name = conversation.name;

			const name = document.createElement("span");
			name.className = "conversation-name";
			name.textContent = "@" + conversation.name;

			const preview = document.createElement("span");
			preview.className = "conversation-preview";
			preview.textContent = conversation.preview;

			button.append(name, preview);
			el.conversationList.appendChild(button);
		}
	}

	async function renderThread() {
		el.thread.replaceChildren();

		if (!activePeerId) {
			const empty = document.createElement("div");
			empty.className = "thread-empty";
			empty.textContent = "Select a conversation on the left, or start a new one.";
			el.thread.appendChild(empty);
			return;
		}

		const conversation = conversationId(currentUserId, activePeerId);
		const all = await idbByIndex(STORE_MESSAGES, "byConversation", conversation);
		const messages = all
			.filter((message) => message.ownerId === currentUserId)
			.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

		if (messages.length === 0) {
			const empty = document.createElement("div");
			empty.className = "thread-empty";
			empty.textContent = "No messages yet. Say hello!";
			el.thread.appendChild(empty);
		}

		for (const message of messages) {
			const bubble = document.createElement("div");
			bubble.className = "bubble " + (message.direction === "out" ? "out" : "in");

			const text = document.createElement("div");
			text.className = "bubble-text";
			text.textContent = message.body;
			bubble.appendChild(text);

			const meta = document.createElement("div");
			meta.className = "bubble-meta";
			let status = "";
			if (message.direction === "out") {
				status =
					message.status === "sent"
						? " · delivered"
						: message.status === "failed"
							? " · not sent"
							: " · sending";
			}
			meta.textContent = formatTime(message.createdAt) + status;
			bubble.appendChild(meta);

			if (message.direction === "out" && message.status === "failed") {
				const retry = document.createElement("button");
				retry.type = "button";
				retry.className = "retry-btn";
				retry.textContent = "Retry";
				retry.dataset.retryId = message.id;
				bubble.appendChild(retry);
			}

			el.thread.appendChild(bubble);
		}

		el.thread.scrollTop = el.thread.scrollHeight;
	}

	function openConversation(peerId, name) {
		activePeerId = Number(peerId);
		localStorage.setItem(activePeerKey, String(activePeerId));
		el.threadHeader.textContent = "@" + name;
		el.threadHeader.hidden = false;
		el.composer.hidden = false;
		hideComposerError();
		renderConversations();
		renderThread();
	}

	// ---------- local backup / restore ----------

	async function exportBackup() {
		const cursor = await idbGet(STORE_META, metaKey("syncCursor"));
		const payload = {
			format: "localfirst-messaging-backup",
			version: 1,
			exportedAt: new Date().toISOString(),
			ownerId: currentUserId,
			identity,
			contacts: await idbAll(STORE_CONTACTS),
			messages: await idbAll(STORE_MESSAGES),
			syncCursor: cursor?.value || "0",
		};

		const blob = new Blob([JSON.stringify(payload, null, 2)], {
			type: "application/json",
		});
		const url = URL.createObjectURL(blob);
		const link = document.createElement("a");
		link.href = url;
		link.download = "messaging-backup-" + new Date().toISOString().slice(0, 10) + ".json";
		document.body.appendChild(link);
		link.click();
		link.remove();
		URL.revokeObjectURL(url);
		showBanner("Backup downloaded. Keep this file private: it contains your key and message text.", "success");
	}

	async function importBackup(file) {
		try {
			const payload = JSON.parse(await file.text());
			if (payload?.format !== "localfirst-messaging-backup") {
				throw new Error("This is not a messaging backup file.");
			}
			if (!payload.identity?.privateKey || !payload.identity?.publicKey) {
				throw new Error("The backup does not contain an encryption key.");
			}
			if (payload.ownerId && payload.ownerId !== currentUserId) {
				throw new Error("This backup belongs to a different account.");
			}

			identity = {
				privateKey: payload.identity.privateKey,
				publicKey: payload.identity.publicKey,
			};
			await idbPut(STORE_META, { key: metaKey("privateKey"), value: identity.privateKey });
			await idbPut(STORE_META, { key: metaKey("publicKey"), value: identity.publicKey });
			await idbPut(STORE_META, { key: metaKey("keyPublished"), value: false });

			for (const contact of payload.contacts || []) {
				if (contact?.userId) await idbPut(STORE_CONTACTS, contact);
			}
			for (const message of payload.messages || []) {
				if (message?.id) await idbPut(STORE_MESSAGES, message);
			}
			await idbPut(STORE_META, {
				key: metaKey("syncCursor"),
				value: String(payload.syncCursor || "0"),
			});

			await renderConversations();
			await renderThread();
			showBanner("Backup restored. Checking for new messages…", "success");
			await sync();
		} catch (error) {
			showBanner("Restore failed: " + error.message);
		}
	}

	// ---------- events ----------

	function wireEvents() {
		el.newChatForm.addEventListener("submit", async (event) => {
			event.preventDefault();
			const username = el.newChatUsername.value.trim();
			el.newChatError.textContent = "";
			if (username.length < 3) {
				el.newChatError.textContent = "Enter a username (at least 3 characters).";
				return;
			}

			const button = el.newChatForm.querySelector("button[type='submit']");
			button.disabled = true;
			try {
				const data = await api(
					"/api/users/lookup?username=" + encodeURIComponent(username)
				);
				if (data.user.isSelf) {
					throw new Error("That is you. Choose another user.");
				}
				if (!data.user.publicKey) {
					throw new Error("This user has not set up messaging yet.");
				}
				await idbPut(STORE_CONTACTS, {
					userId: data.user.id,
					username: data.user.username,
					publicKey: data.user.publicKey,
				});
				el.newChatUsername.value = "";
				openConversation(data.user.id, data.user.username);
			} catch (error) {
				el.newChatError.textContent = error.message;
			} finally {
				button.disabled = false;
			}
		});

		el.conversationList.addEventListener("click", (event) => {
			const button = event.target.closest(".conversation");
			if (!button) return;
			openConversation(button.dataset.peerId, button.dataset.name);
		});

		el.thread.addEventListener("click", async (event) => {
			const button = event.target.closest(".retry-btn");
			if (!button) return;
			const message = await idbGet(STORE_MESSAGES, button.dataset.retryId);
			if (!message) return;
			button.disabled = true;
			await deliverMessage(message);
			await renderConversations();
		});

		el.msgInput.addEventListener("input", () => {
			el.charCount.textContent = String(Math.max(0, MAX_MESSAGE_LENGTH - el.msgInput.value.length));
		});

		el.msgInput.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				el.composer.requestSubmit();
			}
		});

		el.composer.addEventListener("submit", async (event) => {
			event.preventDefault();
			hideComposerError();
			const text = el.msgInput.value.trim();
			if (!text) {
				showComposerError("Write a message first.");
				return;
			}
			if (text.length > MAX_MESSAGE_LENGTH) {
				showComposerError(`Messages must be at most ${MAX_MESSAGE_LENGTH} characters.`);
				return;
			}

			el.sendBtn.disabled = true;
			el.sendBtn.textContent = "Sending…";
			try {
				await sendMessage(text);
				el.msgInput.value = "";
				el.charCount.textContent = String(MAX_MESSAGE_LENGTH);
				hideBanner();
			} catch (error) {
				showComposerError(error.message);
			} finally {
				el.sendBtn.disabled = false;
				el.sendBtn.textContent = "Send";
				el.msgInput.focus();
			}
		});

		el.backupBtn.addEventListener("click", () => {
			exportBackup().catch((error) => showBanner("Backup failed: " + error.message));
		});

		el.restoreBtn.addEventListener("click", () => el.restoreFile.click());
		el.restoreFile.addEventListener("change", () => {
			const file = el.restoreFile.files?.[0];
			if (file) importBackup(file);
			el.restoreFile.value = "";
		});
	}

	// ---------- startup ----------

	async function init() {
		if (!currentUserId) {
			location.href = "/login.html";
			return;
		}

		el.userChip.textContent = "@" + (currentUsername || "me");
		db = await openDb();
		await loadIdentity();
		wireEvents();
		await renderConversations();

		if (activePeerId) {
			const contact = await idbGet(STORE_CONTACTS, activePeerId);
			if (contact) {
				openConversation(activePeerId, contact.username);
			} else {
				activePeerId = 0;
				localStorage.removeItem(activePeerKey);
				await renderThread();
			}
		} else {
			await renderThread();
		}

		await sync();
		setInterval(sync, POLL_INTERVAL_MS);
		document.addEventListener("visibilitychange", () => {
			if (!document.hidden) sync();
		});
		window.addEventListener("online", sync);
	}

	init().catch((error) => {
		console.error("Messaging failed to start", error);
		showBanner("Could not start messaging: " + error.message);
	});
})();
