import { ChatEvents } from "../contracts.js";
import { getRoomBySocketId, roomMembers } from "../store/rooms.js";

const MAX_MESSAGE_LENGTH = 500;
const BURST_LIMIT = 10;
const BURST_WINDOW_MS = 2_000;
const COOLDOWN_MS = 10_000;

export function publishChatEntry(io, room, { userId, username }, activity) {
	const entry = {
		...activity,
		id: room.chatEntries.length + 1,
		userId,
		username,
		createdAt: Date.now(),
	};
	room.chatEntries.push(entry);
	io.to(room.id).emit(ChatEvents.ENTRY, { roomId: room.id, entry });
}

export function handleChatHistory(room, socket, acknowledge) {
	const member = room && roomMembers(room).find(({ socketId }) => socketId === socket.id);
	if (!member) return acknowledge({ ok: false, code: "NOT_IN_ROOM" });
	const blockedUntil = room.chatRateLimits.get(member.userId)?.blockedUntil ?? 0;
	acknowledge({
		ok: true,
		entries: room.chatEntries.slice(member.chatStartIndex),
		retryAfterMs: Math.max(0, blockedUntil - Date.now()),
	});
}

export function handleChatSend(io, socket, payload, acknowledge) {
	if (typeof acknowledge !== "function") return;
	const room = getRoomBySocketId(socket.id);
	if (!room || room.id !== payload?.roomId) {
		return acknowledge({ ok: false, code: "NOT_IN_ROOM" });
	}
	const { requestId } = payload;
	const text = typeof payload.text === "string" ? payload.text.trim() : "";
	if (!text || text.length > MAX_MESSAGE_LENGTH || typeof requestId !== "string" || !requestId || requestId.length > 64) {
		return acknowledge({ ok: false, code: "INVALID_MESSAGE" });
	}

	const { userId } = socket.data;
	const member = roomMembers(room).find(({ socketId }) => socketId === socket.id);
	const now = Date.now();
	const limit = room.chatRateLimits.get(userId) ?? { sentAt: [], blockedUntil: 0 };
	const retryAfterMs = () => Math.max(0, limit.blockedUntil - now);
	if (member.lastChatRequestId === requestId) {
		return acknowledge({ ok: true, retryAfterMs: retryAfterMs() });
	}
	if (limit.blockedUntil > now) {
		return acknowledge({ ok: false, code: "RATE_LIMITED", retryAfterMs: retryAfterMs() });
	}

	limit.sentAt = limit.sentAt.filter((sentAt) => now - sentAt < BURST_WINDOW_MS);
	limit.sentAt.push(now);
	if (limit.sentAt.length >= BURST_LIMIT) limit.blockedUntil = now + COOLDOWN_MS;
	room.chatRateLimits.set(userId, limit);
	member.lastChatRequestId = requestId;
	publishChatEntry(io, room, socket.data, { kind: "message", text });
	acknowledge({ ok: true, retryAfterMs: retryAfterMs() });
}
