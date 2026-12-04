import { randomUUID } from "crypto";

/**
 * Internal room shape:
 * {
 *   id:           string,
 *   name:         string,
 *   hostSocketId: string,
 *   pace:         'chill' | 'slow' | 'fast',
 *   firstPlayerMode: 'rotating' | 'randomized',
 *   lastRotatingStartIndex: number,
 *   isPrivate:    boolean,
 *   password:     string | null,
 *   maxPlayers:   number,
 *   status:       'waiting' | 'in-progress',
 *   players:      Array<{ socketId: string, userId: string, username: string, isConnected: boolean, isReady?: boolean }>,
 * }
 */

/** @type {Map<string, object>} */
const rooms = new Map();

/**
 * @param {string} hostSocketId
 * @param {string} userId
 * @param {string} username
 * @param {import("../contracts.js").RoomCreatePayload} options
 */
export function createRoom(
	hostSocketId,
	userId,
	username,
	{ name, pace, firstPlayerMode, isPrivate, password, maxPlayers, allowSpectators },
) {
	if (getRoomByUserId(userId)) return null;
	const id = randomUUID();
	const room = {
		id,
		name,
		hostSocketId,
		hostUserId: userId,
		hostUsername: username,
		pace: pace ?? "chill",
		firstPlayerMode: firstPlayerMode === "randomized" ? "randomized" : "rotating",
		lastRotatingStartIndex: -1,
		isPrivate: isPrivate ?? false,
		password: password ?? null,
		maxPlayers: Math.min(Math.max(Number(maxPlayers) || 4, 2), 4),
		status: "waiting",
		allowSpectators: allowSpectators === true,
		chatEntries: [],
		chatRateLimits: new Map(),
		spectators: [],
		players: [
			{
				socketId: hostSocketId,
				userId,
				username,
				isConnected: true,
				isReady: true,
				chatStartIndex: 0,
			},
		],
	};
	rooms.set(id, room);
	return room;
}

/** @param {string} roomId */
export function getRoom(roomId) {
	return rooms.get(roomId);
}

/** @returns {object[]} */
export function getAllRooms() {
	return [...rooms.values()];
}

export function roomMembers(room) {
	return [...room.players, ...room.spectators];
}

export function addSpectator(roomId, socketId, userId, username) {
	const room = rooms.get(roomId);
	if (!room?.allowSpectators || getRoomByUserId(userId)) return null;
	room.spectators.push({ socketId, userId, username, isConnected: true, chatStartIndex: room.chatEntries.length });
	return { room };
}

/**
 * @param {string} roomId
 * @param {string} socketId
 * @param {string} userId
 * @param {string} username
 * @returns {{ room: object } | null}
 */
export function addPlayer(roomId, socketId, userId, username) {
	const room = rooms.get(roomId);
	if (!room) return null;
	if (room.players.length >= room.maxPlayers) return null;
	if (room.status !== "waiting") return null;
	if (getRoomByUserId(userId)) return null;

	room.players.push({
		socketId,
		userId,
		username,
		isConnected: true,
		isReady: false,
		chatStartIndex: room.chatEntries.length,
	});
	return { room };
}

/**
 * Removes a member and closes the room if it becomes empty.
 * If the host left, prioritize a seated player as the successor.
 * @param {string} roomId
 * @param {string} socketId
 * @returns {{ room: object, deleted: boolean }}
 */
export function removePlayer(roomId, socketId) {
	const room = rooms.get(roomId);
	if (!room || !roomMembers(room).some((member) => member.socketId === socketId)) {
		return { room: null, deleted: false };
	}

	const wasPlayer = room.players.some((player) => player.socketId === socketId);
	room.players = room.players.filter((p) => p.socketId !== socketId);
	room.spectators = room.spectators.filter((p) => p.socketId !== socketId);

	if (roomMembers(room).length === 0) {
		rooms.delete(roomId);
		return { room, deleted: true };
	}

	// Promote first remaining player to host if host left
	if (room.hostSocketId === socketId) {
		const successor = room.players[0] ?? room.spectators[0];
		room.hostSocketId = successor.socketId;
		room.hostUserId = successor.userId;
		room.hostUsername = successor.username;
		if (room.players.includes(successor)) successor.isReady = true;
	}

	return { room, deleted: false, wasPlayer };
}

/**
 * Updates room settings. Applies only the fields that are explicitly provided.
 * Validation (host check, game status, maxPlayers bounds) is the caller's responsibility.
 * @param {string} roomId
 * @param {Omit<import("../contracts.js").RoomUpdatePayload, "roomId">} updates
 * @returns {object|null}
 */
export function updateRoom(
	roomId,
	{ name, pace, firstPlayerMode, isPrivate, maxPlayers, password, allowSpectators },
) {
	const room = rooms.get(roomId);
	if (!room) return null;

	if (typeof allowSpectators === "boolean") room.allowSpectators = allowSpectators;
	if (name !== undefined) room.name = name;
	if (pace !== undefined) room.pace = pace;
	if (firstPlayerMode === "rotating" || firstPlayerMode === "randomized") {
		room.firstPlayerMode = firstPlayerMode;
	}
	if (isPrivate !== undefined) room.isPrivate = isPrivate;
	if (maxPlayers !== undefined) room.maxPlayers = maxPlayers;
	if (password !== undefined) room.password = password ?? null;

	return room;
}

/** @param {string} socketId */
export function getRoomBySocketId(socketId) {
	for (const room of rooms.values()) {
		if (roomMembers(room).some((p) => p.socketId === socketId)) return room;
	}
	return null;
}

/**
 * Converts internal room to the RoomInfo shape shared with the client (lobby use).
 * @param {object} room
 * @returns {object}
 */
export function toRoomInfo(room) {
	return {
		id: room.id,
		name: room.name,
		hostUserId: room.hostUserId,
		hostUsername: room.hostUsername,
		pace: room.pace,
		firstPlayerMode: room.firstPlayerMode ?? "rotating",
		isPrivate: room.isPrivate,
		maxPlayers: room.maxPlayers,
		currentPlayers: room.players.length,
		allowSpectators: room.allowSpectators,
		currentSpectators: room.spectators.length,
		status: room.status,
	};
}

/**
 * Converts internal room to the full RoomDetail shape (includes player list).
 * @param {object} room
 * @returns {object}
 */
export function toRoomDetail(room) {
	return {
		...toRoomInfo(room),
		password: room.password ?? "",
		spectators: room.spectators.map(({ userId, username }) => ({ userId, username })),
		players: room.players.map(({ userId, username, isConnected, isReady }) => ({
			userId,
			username,
			isConnected,
			isReady,
		})),
	};
}

/**
 * Finds a room by userId (used during reconnect — socketId has changed).
 * @param {string} userId
 * @returns {object | null}
 */
export function getRoomByUserId(userId) {
	for (const room of rooms.values()) {
		if (roomMembers(room).some((p) => p.userId === userId)) return room;
	}
	return null;
}

/**
 * Replaces a player's socketId and marks them as connected.
 * Called when a player reconnects within the grace period.
 * Also updates hostSocketId if the reconnecting player is the host.
 * @param {string} roomId
 * @param {string} userId
 * @param {string} newSocketId
 * @returns {boolean} true if the player was found and updated
 */
export function updatePlayerSocketId(roomId, userId, newSocketId) {
	const room = rooms.get(roomId);
	if (!room) return false;
	const player = roomMembers(room).find((p) => p.userId === userId);
	if (!player) return false;
	player.socketId = newSocketId;
	player.isConnected = true;
	if (room.hostUserId === userId) room.hostSocketId = newSocketId;
	return true;
}

/**
 * Sets the isConnected flag for a player in a room.
 * Called on disconnect (false) before starting the grace-period timer.
 * @param {string} roomId
 * @param {string} userId
 * @param {boolean} isConnected
 * @returns {boolean} true if the player was found
 */
export function setPlayerConnected(roomId, userId, isConnected) {
	const room = rooms.get(roomId);
	if (!room) return false;
	const player = roomMembers(room).find((p) => p.userId === userId);
	if (!player) return false;
	player.isConnected = isConnected;
	return true;
}

/**
 * toggle isReady flag for a player in a room.
 * @param {string} roomId
 * @param {string} userId
 * @returns {boolean} true if the player was found
 */
export function togglePlayerReady(roomId, userId) {
	const room = rooms.get(roomId);
	if (!room) return false;
	const player = room.players.find((p) => p.userId === userId);
	if (!player) return false;
	player.isReady = !player.isReady;
	return true;
}
