import {
	createRoom,
	getRoom,
	addPlayer,
	addSpectator,
	removePlayer,
	updateRoom,
	toRoomInfo,
	toRoomDetail,
	togglePlayerReady,
	getRoomBySocketId,
	getRoomByUserId,
} from "../store/rooms.js";
import { LobbyEvents, RoomEvents, GameEvents } from "../contracts.js";
import { getGame, deleteGame } from "../store/game.js";
import { cancelDisconnect } from "../store/sessions.js";
import { publishChatEntry } from "./chat.js";

function reply(socket, acknowledge, event, payload) {
	if (typeof acknowledge === "function") {
		acknowledge({ ok: event !== RoomEvents.ERROR, ...payload });
	} else {
		socket.emit(event, payload);
	}
}

function rejectExistingRoom(socket, acknowledge) {
	const room = getRoomByUserId(socket.data.userId);
	if (!room) return false;
	reply(socket, acknowledge, RoomEvents.ERROR, {
		code: "ALREADY_IN_ROOM",
		message: "You already have a room. Return to it before joining another.",
		roomId: room.id,
	});
	return true;
}

/**
 * @param {import("socket.io").Server} io
 * @param {import("socket.io").Socket} socket
 * @param {import("../contracts.js").RoomCreatePayload} payload
 */
export function handleRoomCreate(io, socket, payload, acknowledge) {
	if (rejectExistingRoom(socket, acknowledge)) return;
	const { name, pace, firstPlayerMode, isPrivate, password, maxPlayers, allowSpectators } = payload ?? {};
	const { userId, username } = socket.data;

	if (typeof name !== "string" || !name.trim()) {
		return reply(socket, acknowledge, RoomEvents.ERROR, {
			code: "INVALID_PAYLOAD",
			message: "name is required",
		});
	}

	const room = createRoom(socket.id, userId, username, {
		name: name.trim(),
		pace,
		firstPlayerMode,
		isPrivate,
		password,
		maxPlayers,
		allowSpectators,
	});

	if (!room) return;
	socket.leave("lobby");
	socket.join(room.id);
	publishChatEntry(io, room, socket.data, { kind: "join" });

	reply(socket, acknowledge, RoomEvents.JOINED, { roomDetail: toRoomDetail(room) });
	io.to("lobby").emit(LobbyEvents.ROOM_ADDED, toRoomInfo(room));

	console.log(
		`[room] ${username} (${socket.id}) created room: ${room.id} "${name}"`,
	);
}

/**
 * @param {import("socket.io").Server} io
 * @param {import("socket.io").Socket} socket
 * @param {import("../contracts.js").RoomJoinPayload} payload
 */
export function handleRoomJoin(io, socket, payload, acknowledge) {
	if (rejectExistingRoom(socket, acknowledge)) return;
	const { roomId, password } = payload ?? {};
	const { userId, username } = socket.data;

	const room = getRoom(roomId);
	if (!room) {
		return reply(socket, acknowledge, RoomEvents.ERROR, {
			code: "ROOM_NOT_FOUND",
			message: "Room not found",
		});
	}
	if (room.status !== "waiting" && !room.allowSpectators) {
		return reply(socket, acknowledge, RoomEvents.ERROR, {
			code: "GAME_IN_PROGRESS",
			message: "Game already started",
		});
	}
	if (room.players.length >= room.maxPlayers && !room.allowSpectators) {
		return reply(socket, acknowledge, RoomEvents.ERROR, {
			code: "ROOM_FULL",
			message: "Room is full",
		});
	}
	if (room.isPrivate && room.password !== (password ?? null)) {
		return reply(socket, acknowledge, RoomEvents.ERROR, {
			code: "WRONG_PASSWORD",
			message: "Incorrect password",
		});
	}

	const join = room.status === "waiting" && room.players.length < room.maxPlayers ? addPlayer : addSpectator;
	const result = join(roomId, socket.id, userId, username);
	if (!result) {
		return reply(socket, acknowledge, RoomEvents.ERROR, {
			code: "JOIN_FAILED",
			message: "Could not join room",
		});
	}

	socket.leave("lobby");
	socket.join(roomId);
	publishChatEntry(io, room, socket.data, { kind: "join" });

	const joined = { roomDetail: toRoomDetail(room) };
	socket.to(roomId).emit(RoomEvents.JOINED, joined);
	reply(socket, acknowledge, RoomEvents.JOINED, joined);
	io.to("lobby").emit(LobbyEvents.ROOM_UPDATED, toRoomInfo(room));

	console.log(`[room] ${username} (${socket.id}) joined room: ${roomId}`);
}

export function handleRoomLeave(io, socket, payload, acknowledge) {
	const { roomId } = payload ?? {};
	const { userId, username } = socket.data;
	const currentRoom = getRoomBySocketId(socket.id);
	if (!currentRoom || currentRoom.id !== roomId) {
		return reply(socket, acknowledge, RoomEvents.ERROR, {
			code: "NOT_IN_ROOM",
			message: "This connection is not in the requested room",
		});
	}

	socket.leave(roomId);
	socket.join("lobby");
	removeRoomMember(io, roomId, socket.id, userId, username);
	reply(socket, acknowledge, RoomEvents.LEFT, { roomId });
}

export function removeRoomMember(io, roomId, socketId, userId, username) {
	const { room, deleted, wasPlayer } = removePlayer(roomId, socketId);
	if (!room) return;
	cancelDisconnect(userId, roomId, socketId);

	if (deleted) {
		deleteGame(roomId);
		io.to("lobby").emit(LobbyEvents.ROOM_REMOVED, roomId);
		return;
	}

	publishChatEntry(io, room, { userId, username }, { kind: "leave" });
	const game = getGame(roomId);
	if (game && wasPlayer) {
		deleteGame(roomId);
		room.status = "waiting";
		io.to(roomId).emit(GameEvents.ENDED, { reason: "player_left", username, roomId });
	}
	io.to(roomId).emit(RoomEvents.LEFT, {
		roomId,
		roomDetail: toRoomDetail(room),
	});
	io.to("lobby").emit(LobbyEvents.ROOM_UPDATED, toRoomInfo(room));
}

/**
 * @param {import("socket.io").Server} io
 * @param {import("socket.io").Socket} socket
 * @param {import("../contracts.js").RoomUpdatePayload} payload
 */
export function handleRoomUpdate(io, socket, payload) {
	const { roomId, name, pace, firstPlayerMode, isPrivate, maxPlayers, password, allowSpectators, confirmRemoveSpectators } = payload ?? {};
	const { userId, username } = socket.data;

	const room = getRoom(roomId);
	if (!room) {
		return socket.emit(RoomEvents.ERROR, {
			code: "ROOM_NOT_FOUND",
			message: "Room not found",
		});
	}
	if (room.hostUserId !== userId || room.hostSocketId !== socket.id) {
		return socket.emit(RoomEvents.ERROR, {
			code: "NOT_HOST",
			message: "Only the host can update room settings",
		});
	}
	if (room.status !== "waiting") {
		return socket.emit(RoomEvents.ERROR, {
			code: "GAME_IN_PROGRESS",
			message: "Cannot change settings while a game is in progress",
		});
	}
	if (maxPlayers !== undefined && maxPlayers < room.players.length) {
		return socket.emit(RoomEvents.ERROR, {
			code: "MAX_PLAYERS_TOO_LOW",
			message: `maxPlayers cannot be less than the current player count (${room.players.length})`,
		});
	}

	if (allowSpectators === false && room.spectators.length) {
		if (room.spectators.some((member) => member.userId === userId)) {
			return socket.emit(RoomEvents.ERROR, { code: "HOST_MUST_PLAY", message: "Switch to Play before disabling spectators." });
		}
		if (confirmRemoveSpectators !== true) {
			return socket.emit(RoomEvents.ERROR, { code: "CONFIRM_REMOVE_SPECTATORS", message: "Confirm removal of all spectators." });
		}
		const removedSpectators = room.spectators;
		for (const spectator of removedSpectators) {
			cancelDisconnect(spectator.userId, roomId, spectator.socketId);
			const guest = io.sockets.sockets.get(spectator.socketId);
			if (guest) {
				guest.leave(roomId);
				guest.join("lobby");
				guest.emit(RoomEvents.SPECTATING_DISABLED, { roomId });
			}
		}
		room.spectators = [];
		for (const spectator of removedSpectators) {
			publishChatEntry(io, room, spectator, { kind: "leave" });
		}
	}

	const clampedMaxPlayers =
		maxPlayers !== undefined
			? Math.min(Math.max(Number(maxPlayers), 2), 4)
			: undefined;

	updateRoom(roomId, {
		name: name?.trim(),
		pace,
		firstPlayerMode,
		isPrivate,
		maxPlayers: clampedMaxPlayers,
		allowSpectators,
		password,
	});

	io.to(roomId).emit(RoomEvents.UPDATED, { roomDetail: toRoomDetail(room) });
	io.to("lobby").emit(LobbyEvents.ROOM_UPDATED, toRoomInfo(room));

	console.log(`[room] ${username} (userId: ${userId}) updated room: ${roomId}`);
}

/**
 * @param {import("socket.io").Server} io
 * @param {import("socket.io").Socket} socket
 */
export function handleRoomReady(io, socket) {
	const { userId, username } = socket.data;
	const room = getRoomBySocketId(socket.id);
	if (!room) {
		return socket.emit(RoomEvents.ERROR, {
			code: "ROOM_NOT_FOUND",
			message: "Room not found",
		});
	}

	if (room.status !== "waiting") return;
	const success = togglePlayerReady(room.id, userId);
	if (!success) {
		return socket.emit(RoomEvents.ERROR, {
			code: "PLAYER_NOT_FOUND",
			message: "Player not found in room",
		});
	}

	const player = room.players.find((member) => member.userId === userId);
	publishChatEntry(io, room, player, { kind: "ready", isReady: player.isReady });
	io.to(room.id).emit(RoomEvents.UPDATED, { roomDetail: toRoomDetail(room) });
	io.to("lobby").emit(LobbyEvents.ROOM_UPDATED, toRoomInfo(room));

	console.log(
		`[room] ${username} (userId: ${userId}) toggled ready in room: ${room.id}`,
	);
}

export function handleRoomRole(io, socket, payload) {
	const room = getRoomBySocketId(socket.id);
	if (!room || room.id !== payload?.roomId || room.status !== "waiting") return;
	const { role } = payload;
	if (role !== "player" && role !== "spectator") return;
	const from = role === "player" ? room.spectators : room.players;
	const index = from.findIndex((member) => member.socketId === socket.id);
	if (index === -1) return;
	if (role === "player" && room.players.length >= room.maxPlayers) {
		return socket.emit(RoomEvents.ERROR, { code: "ROOM_FULL", message: "No player seats are available." });
	}
	if (role === "spectator" && !room.allowSpectators) return;
	const [member] = from.splice(index, 1);
	if (role === "player") {
		room.players.push({ ...member, viewedPlayerId: undefined, isReady: room.hostUserId === member.userId });
	} else {
		room.spectators.push({ ...member, isReady: undefined });
	}
	publishChatEntry(io, room, member, { kind: "role", role });
	io.to(room.id).emit(RoomEvents.UPDATED, { roomDetail: toRoomDetail(room) });
	io.to("lobby").emit(LobbyEvents.ROOM_UPDATED, toRoomInfo(room));
}
